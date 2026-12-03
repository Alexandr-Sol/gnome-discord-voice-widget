// SPDX-License-Identifier: GPL-3.0-or-later
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// overlay-position index -> [column, row]: 0 start, 1 center, 2 end.
const POSITIONS = [[0, 0], [0, 1], [0, 2], [2, 0], [2, 1], [2, 2], [1, 0], [1, 2]];
const ALIGN = [Clutter.ActorAlign.START, Clutter.ActorAlign.CENTER, Clutter.ActorAlign.END];
const MARGIN = 24;
const FADE = 180;
const LINGER = 1200;
// Silent participants stay readable but recede, so only the speaker draws the eye.
const SILENT_OPACITY = 128;
// Appearing slides in this far (px at 1080p) from the overlay's own screen edge.
const APPEAR_SHIFT = 10;
// Alt+Tab hides the panel for a moment; wait that out before drawing attention.
const APPEAR_DELAY = 300;

// Call participants at the chosen spot of the primary monitor while the top panel is hidden (fullscreen app).
// Rows are updated in place and only fade, so nothing jumps in peripheral vision during a game.
export class Overlay {
    constructor(icons) {
        this._icons = icons;
        this._rows = new Map();
        this._position = POSITIONS[1];
        // Not reactive, so clicks reach the game underneath.
        this.actor = new St.BoxLayout({style_class: 'discord-voice-overlay',
            orientation: Clutter.Orientation.VERTICAL, reactive: false, visible: false});
        Main.layoutManager.addTopChrome(this.actor);
        // A focused fullscreen game is scanned out directly, bypassing composition and so this actor;
        // inhibit that while we're on screen, like GNOME's own popups (boxpointer.js) do.
        this.actor.connect('notify::mapped', () => {
            if (this.actor.mapped)
                global.compositor.disable_unredirect();
            else
                global.compositor.enable_unredirect();
        });
        // GNOME hides the panel box over fullscreen apps and shows it again in the overview.
        this._panelSignal = Main.layoutManager.panelBox.connect('notify::visible', () => this._place());
    }

    // `self` carries our own mic/sound state, which Discord reports apart from voice states.
    // `ping` is set only while the connection is poor (null otherwise; 0 when there's no route at all).
    update(people, position, self = {}, ping = null) {
        this._position = POSITIONS[position] ?? POSITIONS[1];
        this._syncPing(ping);
        const ids = new Set(people.map(p => p.id));
        for (const [id, entry] of this._rows) {
            if (ids.has(id) || entry.leaving)
                continue;
            entry.leaving = true;
            entry.opacity = SILENT_OPACITY;
            // Dim at once like a silent row, linger, then fade, so pauses between phrases don't blink the row.
            entry.row.ease({opacity: SILENT_OPACITY, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._destroyed || !entry.leaving)
                        return;
                    entry.row.ease({opacity: 0, delay: LINGER - FADE, duration: FADE,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: () => {
                            if (this._destroyed || !entry.leaving)
                                return;
                            this._rows.delete(id);
                            entry.row.destroy();
                            this._place();
                        }});
                }});
        }
        for (const [index, person] of people.entries()) {
            let entry = this._rows.get(person.id);
            if (!entry) {
                entry = this._createRow();
                this._rows.set(person.id, entry);
                this.actor.add_child(entry.row);
            }
            // A row that was fading out comes back: force a new fade towards its target.
            if (entry.leaving)
                entry.opacity = -1;
            entry.leaving = false;
            // Pills hug their content and line up with the screen edge they sit at.
            entry.row.x_align = ALIGN[this._position[0]];
            if (entry.avatarPath !== person.avatar_path) {
                entry.avatarPath = person.avatar_path;
                const uri = person.avatar_path && Gio.File.new_for_path(person.avatar_path).get_uri();
                entry.avatar.style = uri ? `background-image: url("${uri}"); background-size: cover;` : null;
                entry.avatar.child = uri ? null : new St.Icon({icon_name: 'avatar-default-symbolic',
                    style_class: 'discord-voice-overlay-avatar-icon'});
            }
            entry.label.text = person.nick;
            const isSelf = person.id === self.id;
            const deaf = person.deaf || person.self_deaf || (isSelf && self.deaf);
            const mute = person.mute || person.self_mute || (isSelf && self.mute);
            // Deafened implies muted, so one badge says it all.
            entry.status.visible = Boolean(deaf || mute);
            if (entry.status.visible) entry.status.gicon = deaf ? this._icons.deaf : this._icons.mute;
            const opacity = person.speaking ? 255 : SILENT_OPACITY;
            if (entry.opacity !== opacity) {
                entry.opacity = opacity;
                entry.row.ease({opacity, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
            this.actor.set_child_at_index(entry.row, index + 1);
        }
        this._place();
    }

    // A pill of its own at the top: it must show even when nobody (including us) is speaking.
    _syncPing(ping) {
        const shown = ping !== null;
        if (!this._ping) {
            this._ping = new St.BoxLayout({style_class: 'discord-voice-overlay-row discord-voice-overlay-ping',
                opacity: 0, visible: false});
            this._ping.add_child(new St.Icon({gicon: this._icons.network, style_class: 'discord-voice-overlay-ping-icon',
                y_align: Clutter.ActorAlign.CENTER}));
            this._pingLabel = new St.Label({style_class: 'discord-voice-overlay-ping-label', y_align: Clutter.ActorAlign.CENTER});
            this._ping.add_child(this._pingLabel);
            this.actor.insert_child_at_index(this._ping, 0);
        }
        this._ping.x_align = ALIGN[this._position[0]];
        if (shown) this._pingLabel.text = ping > 0 ? `${ping} ${_('ms')}` : _('No route');
        if (shown === this._pingShown) return;
        this._pingShown = shown;
        if (shown) this._ping.show();
        this._ping.ease({opacity: shown ? 255 : 0, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._destroyed || this._pingShown) return;
                this._ping.hide();
                this._place();
            }});
    }

    _createRow() {
        const row = new St.BoxLayout({style_class: 'discord-voice-overlay-row', opacity: 0});
        const avatar = new St.Bin({style_class: 'discord-voice-overlay-avatar', y_align: Clutter.ActorAlign.CENTER});
        const label = new St.Label({style_class: 'discord-voice-overlay-nick', y_align: Clutter.ActorAlign.CENTER});
        row.add_child(avatar);
        row.add_child(label);
        const status = new St.Icon({style_class: 'discord-voice-overlay-status', visible: false,
            y_align: Clutter.ActorAlign.CENTER});
        row.add_child(status);
        return {row, avatar, label, status, opacity: 0, avatarPath: undefined, leaving: false};
    }

    _place() {
        const wasVisible = this.actor.visible;
        // Leaving rows count too, so the last one can finish fading out.
        this.actor.visible = !Main.layoutManager.panelBox.visible && (this._rows.size > 0 || this._pingShown);
        if (!this.actor.visible) {
            // Vanish at once: the panel or overview is coming back and a fading overlay would sit on it.
            this.actor.remove_all_transitions();
            return;
        }
        const monitor = Main.layoutManager.primaryMonitor;
        // Size the overlay like a game HUD: a fixed share of the screen height, 1080p being 1:1.
        // CSS px already include the integer UI scale, so divide it out; em keeps the user's text scaling.
        const scale = monitor.height / 1080 / St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const style = `font-size: ${(0.9 * scale).toFixed(2)}em;`;
        if (this.actor.style !== style)
            this.actor.style = style;
        const margin = Math.round(MARGIN * scale);
        const [, width] = this.actor.get_preferred_width(-1);
        const [, height] = this.actor.get_preferred_height(width);
        const at = (start, size, own, slot) => Math.round(start + [margin, (size - own) / 2, size - own - margin][slot]);
        const x = at(monitor.x, monitor.width, width, this._position[0]);
        const y = at(monitor.y, monitor.height, height, this._position[1]);
        // Glide when the list grows or shrinks around a centred anchor instead of jumping.
        if (wasVisible && this.actor.get_transition('opacity')) {
            // Still appearing: retarget the slide instead of restarting it without its delay.
            for (const [name, value] of [['x', x], ['y', y]]) {
                const transition = this.actor.get_transition(name);
                if (transition) transition.set_to(value);
                else this.actor[name] = value;
            }
            return;
        }
        if (wasVisible) {
            this.actor.ease({x, y, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return;
        }
        const shift = Math.round(APPEAR_SHIFT * scale);
        const [column, row] = this._position;
        const dx = column === 0 ? -shift : column === 2 ? shift : 0;
        const dy = column !== 1 ? 0 : row === 0 ? -shift : shift;
        this.actor.set_position(x + dx, y + dy);
        this.actor.opacity = 0;
        this.actor.ease({x, y, opacity: 255, delay: APPEAR_DELAY, duration: FADE,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    destroy() {
        this._destroyed = true;
        Main.layoutManager.panelBox.disconnect(this._panelSignal);
        // Property notifications stop during destroy, so restore unredirect explicitly.
        if (this.actor.mapped)
            global.compositor.enable_unredirect();
        this.actor.destroy();
    }
}
