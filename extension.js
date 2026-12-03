// SPDX-License-Identifier: GPL-3.0-or-later
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {adjustAnimationTime} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {Bridge} from './bridge.js';
import {Overlay} from './overlay.js';

// Clutter's ease interpolates to fractional heights, and parent boxes round them differently
// each frame, so neighbouring rows jitter by a pixel. Step the height in whole pixels instead.
function easeHeight(actor, {height, opacity, duration = 0, mode = Clutter.AnimationMode.EASE_OUT_QUAD, onComplete}) {
    actor._pixelTimeline?.stop();
    actor._pixelTimelineDestroyId ??= actor.connect('destroy', () => actor._pixelTimeline?.stop());
    const from = {height: actor.height, opacity: actor.opacity};
    const to = {height: Math.round(height), opacity};
    const apply = progress => {
        actor.height = Math.round(from.height + (to.height - from.height) * progress);
        if (to.opacity !== undefined)
            actor.opacity = Math.round(from.opacity + (to.opacity - from.opacity) * progress);
    };
    const finish = () => {
        actor._pixelTimeline = null;
        apply(1);
        onComplete?.();
    };
    const ms = adjustAnimationTime(duration);
    if (ms <= 0) {
        finish();
        return;
    }
    const timeline = new Clutter.Timeline({actor, duration: ms, progress_mode: mode});
    actor._pixelTimeline = timeline;
    timeline.connect('new-frame', () => apply(timeline.get_progress()));
    timeline.connect('completed', finish);
    timeline.start();
}

const SILENT_AVATAR_OPACITY = 128;

export default class DiscordVoice extends Extension {
    _statusText(status) {
        switch (status) {
        case 'starting': return _('Starting…');
        case 'connecting': return _('Connecting to Discord…');
        case 'discord_unavailable': return _('Discord is not running');
        case 'auth_required': return _('Authorization required');
        case 'authorizing': return _('Confirm prompt in Discord');
        case 'authenticating': return _('Authorizing…');
        case 'ready': return _('Discord connected');
        case 'error': return _('Connection error');
        default: return status;
        }
    }

    enable() {
        this._settings = this.getSettings();
        this._people = new Map();
        this._savedKey = '';
        this._held = [];
        this._hold = 0;
        this._state = null;
        this._button = new PanelMenu.Button(0.5, 'Discord Voice');
        this._button.add_style_class_name('discord-voice-button');
        // Native allocation switches padding when the animated request leads its allocation.
        this._button.connect('style-changed', () => {
            this._cssPadding = this._button._natHPadding;
            this._button._minHPadding = this._button._natHPadding;
            this._updatePadding();
        });
        const box = new St.BoxLayout({style_class: 'discord-voice-panel-box'});
        this._panelBox = box;
        this._avatars = new Map();
        this._widgetWidth = -1;
        this._icons = {
            discord: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/discord-symbolic.svg`)}),
            mute: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/mic-off-symbolic.svg`)}),
            deaf: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/deaf-symbolic.svg`)}),
            muteFlat: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/mic-off-plain-symbolic.svg`)}),
            deafFlat: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/headphones-off-symbolic.svg`)}),
            network: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/network-poor-symbolic.svg`)}),
            warning: new Gio.FileIcon({file: Gio.File.new_for_path(`${this.path}/icons/warning-symbolic.svg`)}),
        };
        this._icon = new St.Icon({gicon: this._icons.discord, style_class: 'discord-voice-panel-icon'});
        this._speakers = new St.BoxLayout({style_class: 'discord-voice-speakers',
            y_align: Clutter.ActorAlign.CENTER});
        this._label = new St.Label({text: 'Discord', y_align: Clutter.ActorAlign.CENTER});
        this._iconHolder = new Clutter.Actor({layout_manager: new Clutter.FixedLayout(),
            y_align: Clutter.ActorAlign.CENTER});
        this._iconHolder.add_child(this._icon);
        box.add_child(this._iconHolder);
        // Shown next to the Discord glyph while authorization is needed.
        this._warnIcon = new St.Icon({gicon: this._icons.warning, style_class: 'discord-voice-panel-icon',
            y_align: Clutter.ActorAlign.CENTER, visible: false});
        box.add_child(this._warnIcon);
        box.add_child(this._label);
        box.add_child(this._speakers);
        this._panelContent = new Clutter.Actor({layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true, y_align: Clutter.ActorAlign.CENTER, min_width: 0, natural_width: 0});
        // Pin the content to one edge of the clipped area so the widget grows towards the other.
        this._pin = new Clutter.AlignConstraint({source: this._panelContent,
            align_axis: Clutter.AlignAxis.X_AXIS, factor: this._settings.get_int('reveal-direction') ? 0 : 1});
        box.add_constraint(this._pin);
        this._panelContent.add_child(box);
        this._button.add_child(this._panelContent);
        const panelBox = ['left', 'center', 'right'][this._settings.get_int('panel-alignment')];
        Main.panel.addToStatusArea(this.uuid, this._button,
            this._settings.get_int('panel-position'), panelBox);
        const menu = this._button.menu;
        this._heading = new PopupMenu.PopupMenuItem('Discord Voice', {reactive: false});
        menu.addMenuItem(this._heading);
        this._heading.label.x_expand = true;
        this._metrics = new St.Label({text: _('Starting…'), x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER, style_class: 'discord-voice-metrics'});
        this._heading.add_child(this._metrics);
        this._error = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._error.label.add_style_class_name('discord-voice-error');
        this._error.label.clutter_text.line_wrap = true;
        this._error.hide();
        menu.addMenuItem(this._error);
        this._authorize = menu.addAction(_('Authorize Discord'), () => this._command('authorize'));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Participants')));
        const scrollItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const scroll = new St.ScrollView({style_class: 'discord-voice-participants', x_expand: true,
            overlay_scrollbars: true});
        this._participantsScroll = scroll;
        this._participants = new PopupMenu.PopupMenuSection();
        scroll.set_child(this._participants.actor);
        scrollItem.add_child(scroll);
        menu.addMenuItem(scrollItem);
        this._empty = new PopupMenu.PopupMenuItem(_('No voice connection'), {reactive: false});
        this._participants.addMenuItem(this._empty);
        this._recent = new PopupMenu.PopupSubMenuMenuItem(_('Recent channels'));
        this._recent.menu.actor.add_style_class_name('discord-voice-recent-menu');
        // Route GNOME's submenu height animation through whole-pixel steps.
        const recentActor = this._recent.menu.actor;
        const nativeEase = recentActor.ease;
        recentActor.ease = params => typeof params.height === 'number'
            ? easeHeight(recentActor, params) : nativeEase.call(recentActor, params);
        menu.addMenuItem(this._recent);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(_('Settings'), () => this.openPreferences());
        this._hangup = menu.addAction(_('Leave voice channel'), () => this._command('hang-up'));
        this._settingsSignal = this._settings.connect('changed', (_, key) => {
            if (key === 'reveal-direction')
                this._pin.factor = this._settings.get_int('reveal-direction') ? 0 : 1;
            if (key === 'panel-alignment' || key === 'panel-position')
                this._placeIndicator();
            this._sync();
        });
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._syncStatus();
            return GLib.SOURCE_CONTINUE;
        });
        this._sync();
        this._bridge = new Bridge(this.path, state => {
            this._state = state;
            this._error.hide();
            this._sync();
        }, message => {
            this._error.label.text = message;
            this._error.show();
        });
    }

    _placeIndicator() {
        this._button.menu.close({animate: false});
        const box = [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox]
            [this._settings.get_int('panel-alignment')];
        const container = this._button.container;
        container.get_parent()?.remove_child(container);
        const position = Math.min(this._settings.get_int('panel-position'), box.get_n_children());
        box.insert_child_at_index(container, position);
    }

    _command(name, ...args) {
        this._error.hide();
        this._bridge?.command(name, ...args);
    }

    _volumeRow(title, maximum, commit) {
        const item = new PopupMenu.PopupBaseMenuItem({activate: false});
        item.x_expand = true;
        const label = new St.Icon({icon_name: maximum === 100 ? 'audio-input-microphone-symbolic' : 'audio-volume-high-symbolic',
            icon_size: 16, y_align: Clutter.ActorAlign.CENTER});
        item.add_style_class_name('discord-voice-volume');
        const slider = new Slider(0);
        slider.x_expand = true;
        slider.accessible_name = title;
        const valueLabel = new St.Label({text: '', y_align: Clutter.ActorAlign.CENTER,
            style_class: 'discord-voice-volume-value'});
        item.add_child(label);
        item.add_child(slider);
        item.add_child(valueLabel);
        let syncing = false;
        let dragging = false;
        let pending = 0;
        const row = {item, slider, sync(value) {
            if (pending || dragging)
                return;
            syncing = true;
            slider.value = Math.max(0, Math.min(maximum, value)) / maximum;
            valueLabel.text = `${Math.round(slider.value * maximum)}%`;
            syncing = false;
        }};
        slider.connect('drag-begin', () => { dragging = true; });
        slider.connect('drag-end', () => { dragging = false; });
        slider.connect('notify::value', () => {
            valueLabel.text = `${Math.round(slider.value * maximum)}%`;
            if (syncing)
                return;
            if (pending)
                GLib.source_remove(pending);
            // Debounce scrolling and keyboard input as well as pointer dragging.
            pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
                pending = 0;
                commit(Math.round(slider.value * maximum));
                return GLib.SOURCE_REMOVE;
            });
        });
        item.connect('destroy', () => {
            if (pending)
                GLib.source_remove(pending);
        });
        return row;
    }

    _syncStatus() {
        const state = this._state;
        if (!state) return;
        const parts = [];
        if (state.channel && state.authenticated) {
            const connection = state.connection;
            if (connection?.state === 'NO_ROUTE') parts.push(_('No route'));
            else if (connection?.state && connection.state !== 'VOICE_CONNECTED') parts.push(_('Connecting…'));
            // average_ping covers the whole call and barely moves; Discord sends a fresh last_ping every 5 s.
            const ping = Math.round(connection?.last_ping || connection?.average_ping || 0);
            if (ping > 0) parts.push(`${ping} ${_('ms')}`);
            if (state.connected_since) {
                const seconds = Math.max(0, Math.floor(Date.now() / 1000 - state.connected_since));
                parts.push(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
            }
        } else {
            parts.push(state.authenticated ? _('Not in a voice channel') : this._statusText(state.status));
        }
        this._metrics.text = parts.join(' · ');
    }

    _sync() {
        const state = this._state;
        const connected = Boolean(state?.channel);
        const authenticated = Boolean(state?.authenticated);
        // Authorization needs a click in the menu, so the widget shows up even when hidden outside calls.
        const needsAuth = ['auth_required', 'authorizing'].includes(state?.status);
        this._button.visible = !this._settings.get_boolean('hide-when-disconnected') || connected || needsAuth;
        const poor = connected && Boolean(state.connection?.poor);
        // Same yellow for both; the badge tells them apart ("!" for authorization, signal bars for the network).
        if (needsAuth || poor) this._button.add_style_class_name('warning');
        else this._button.remove_style_class_name('warning');
        this._heading.label.text = connected ? state.channel.name : 'Discord Voice';
        const always = this._settings.get_int('avatar-display') === 1;
        let speakers = connected ? state.participants.filter(p => always || p.speaking) : [];
        // Keep the last speakers briefly so pauses in speech don't blink the pill.
        if (speakers.length || !connected) {
            this._clearHold();
            this._held = speakers;
        } else if (this._held.length) {
            this._hold ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                this._hold = 0;
                this._held = [];
                this._sync();
                return GLib.SOURCE_REMOVE;
            });
            // Held speakers are in a pause between phrases: show them as silent (dimmed).
            speakers = this._held.map(person => ({...person, speaking: false}));
        }
        const showName = connected && this._settings.get_boolean('show-channel-name');
        const muted = Boolean(state?.voice?.mute || state?.voice?.deaf);
        // Blue pill only while there is something to show; otherwise a bare mic icon keeps the menu reachable.
        const idle = !showName && !muted && !speakers.length && !needsAuth && !poor;
        if (showName) this._button.add_style_class_name('with-label');
        else this._button.remove_style_class_name('with-label');
        this._button.remove_style_pseudo_class('idle');
        if (idle) this._button.add_style_pseudo_class('idle');
        this._setPanelValue(this._label, 'text', showName
            ? `${state.channel.name}${always ? '' : ` · ${state.participants.length}`}` : '', showName);
        // The Discord glyph stands in until the microphone or sound is switched off.
        // Our own mute wins over the network badge: it is why others can't hear us, and yellow still tells of the network.
        this._setPanelValue(this._icon, 'gicon', state?.voice?.deaf ? this._icons.deaf
            : muted ? this._icons.mute : poor ? this._icons.network : this._icons.discord);
        // All three badges are round like the avatars.
        const dsize = Math.max(16, Main.panel.height - 14);
        this._icon.style = `icon-size: ${dsize}px;`;
        this._iconHolder.set_size(dsize, dsize);
        this._warnIcon.style = `icon-size: ${dsize}px;`;
        this._setPanelValue(this._warnIcon, 'gicon', this._icons.warning, needsAuth);
        this._syncSpeakers(speakers);
        if (this._settings.get_boolean('fullscreen-overlay')) {
            const overlayAlways = this._settings.get_int('overlay-display') === 1;
            const overlayPeople = connected ? state.participants.filter(p => overlayAlways || p.speaking) : [];
            (this._overlay ??= new Overlay(this._icons)).update(overlayPeople, this._settings.get_int('overlay-position'),
                {id: state?.user?.id, mute: Boolean(state?.voice?.mute), deaf: Boolean(state?.voice?.deaf)},
                poor ? (state.connection.state === 'NO_ROUTE' ? 0 : Math.round(state.connection.last_ping || 0)) : null);
        } else {
            this._overlay?.destroy();
            this._overlay = null;
        }
        this._authorize.visible = !authenticated;
        this._authorize.setSensitive(Boolean(state) && !['discord_unavailable', 'connecting', 'starting', 'authorizing', 'authenticating'].includes(state.status));
        this._hangup.setSensitive(connected);
        this._updatePadding();
        this._syncStatus();
        if (state?.status_message) {
            this._error.label.text = state.status_message;
            this._error.show();
        }
        this._syncParticipants(state?.participants || []);
        this._syncChannels();
    }

    // Side gap = top/bottom gap whatever the panel height, so a lone icon is a circle.
    _updatePadding() {
        const button = this._button;
        const fitted = !button.has_style_class_name('with-label') && Main.panel.height && this._panelContent.height;
        const pad = fitted ? Math.round((Main.panel.height - this._panelContent.height) / 2) : this._cssPadding;
        if (button._natHPadding === pad)
            return;
        button._minHPadding = button._natHPadding = pad;
        button.queue_relayout();
    }

    _clearHold() {
        if (this._hold)
            GLib.source_remove(this._hold);
        this._hold = 0;
    }

    _syncSpeakers(speakers) {
        this._button.accessible_name = speakers.length
            ? `${_('Discord Voice')} · ${_('Participants')}: ${speakers.map(p => p.nick).join(', ')}` : _('Discord Voice');
        const talking = speakers.filter(p => p.speaking);
        if (talking.length) this._button.accessible_name += ` · ${_('Speaking')}: ${talking.map(p => p.nick).join(', ')}`;
        if (['auth_required', 'authorizing'].includes(this._state?.status)) this._button.accessible_name += ` · ${_('Authorization required')}`;
        if (this._state?.channel && this._state.connection?.poor) this._button.accessible_name += ` · ${_('Poor connection')}`;
        if (this._state?.voice?.deaf) this._button.accessible_name += ` · ${_('Deafened')}`;
        else if (this._state?.voice?.mute) this._button.accessible_name += ` · ${_('Muted')}`;
        const ids = new Set(speakers.map(person => person.id));
        for (const [id, avatar] of this._avatars) {
            if (ids.has(id) || avatar._leaving) continue;
            avatar._leaving = true;
            avatar.ease({opacity: 0, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    this._avatars.delete(id);
                    avatar.destroy();
                    this._speakers.visible = this._avatars.size > 0;
                    this._resizeWidget();
                }});
        }
        if (speakers.length) this._speakers.show();
        for (const [index, person] of speakers.entries()) {
            let avatar = this._avatars.get(person.id);
            if (!avatar) {
                // The avatar plus, when muted, a flat mic/headphones glyph: the pill reads as the avatar's tail.
                avatar = new St.BoxLayout({style_class: 'discord-voice-panel-person', opacity: 0,
                    y_align: Clutter.ActorAlign.CENTER});
                avatar._image = new St.Bin({style_class: 'discord-voice-panel-avatar', y_align: Clutter.ActorAlign.CENTER});
                avatar._status = new St.Icon({style_class: 'discord-voice-panel-status', visible: false,
                    y_align: Clutter.ActorAlign.CENTER});
                avatar.add_child(avatar._image);
                avatar.add_child(avatar._status);
                this._avatars.set(person.id, avatar);
                this._speakers.add_child(avatar);
            }
            // No ring: speakers are at full opacity and silent avatars dimmed, so the image keeps every pixel.
            const opacity = person.speaking ? 255 : SILENT_AVATAR_OPACITY;
            if (avatar._leaving || avatar._opacityTarget === undefined) {
                avatar.remove_all_transitions();
                avatar._leaving = false;
                avatar._opacityTarget = opacity;
                // Fade in only once the container has grown, or the avatar shows clipped.
                this._resizeWidget();
                avatar.ease({opacity, duration: 160, delay: this._growDelay(),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } else if (avatar._opacityTarget !== opacity) {
                avatar._opacityTarget = opacity;
                avatar.ease({opacity, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
            // Same as the Discord glyph badge: panel height minus pill border and gap.
            const size = Math.max(12, Main.panel.height - 14);
            // Our own mic/sound state is already the main badge, so we never get the tail.
            const self = person.id === this._state?.user?.id;
            const deaf = !self && (person.deaf || person.self_deaf);
            const status = deaf ? 'deaf' : !self && (person.mute || person.self_mute) ? 'mute' : '';
            const key = JSON.stringify([person.avatar_path, person.nick, size, status]);
            if (avatar._key !== key) {
                avatar._key = key;
                const image = avatar._image;
                avatar.accessible_name = person.nick + (deaf ? ` · ${_('sound off')}` : status ? ` · ${_('mic off')}` : '');
                image.child = null;
                image.style = `width: ${size}px; height: ${size}px;`;
                if (person.avatar_path) {
                    const uri = Gio.File.new_for_path(person.avatar_path).get_uri();
                    image.style += ` background-image: url("${uri}"); background-size: cover;`;
                } else {
                    image.child = new St.Icon({icon_name: 'avatar-default-symbolic',
                        style_class: 'discord-voice-avatar-icon', style: `icon-size: ${size}px;`});
                }
                if (status) {
                    avatar.add_style_class_name('muted');
                    avatar._status.gicon = deaf ? this._icons.deafFlat : this._icons.muteFlat;
                } else avatar.remove_style_class_name('muted');
                avatar._status.visible = Boolean(status);
                const glyph = Math.round(size * 0.7);
                avatar.style = `height: ${size}px; spacing: ${Math.round(size * 0.15)}px;`
                    + (status ? ` padding-right: ${Math.round(size * 0.3)}px;` : '');
                avatar._status.style = `icon-size: ${glyph}px;`;
                this._resizeWidget();
            }
            this._speakers.set_child_at_index(avatar, index);
        }
        this._speakers.visible = this._avatars.size > 0;
        this._resizeWidget();
    }

    _setPanelValue(actor, property, value, visible = true) {
        const key = JSON.stringify([value?.to_string?.() ?? value, visible]);
        if (actor._target === key) return;
        actor._target = key;
        actor.remove_all_transitions();
        const apply = () => {
            actor[property] = value;
            actor.visible = visible;
            actor.opacity = visible ? 0 : 255;
            this._resizeWidget();
            if (visible) actor.ease({opacity: 255, duration: 100, delay: this._growDelay(),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        };
        if (!actor.visible || !actor.mapped) apply();
        else actor.ease({opacity: 0, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: apply});
    }

    _resizeWidget() {
        // Keep content at natural size while the outer allocation changes width.
        this._panelBox.width = -1;
        const [, width] = this._panelBox.get_preferred_width(-1);
        this._panelBox.width = width;
        const [, height] = this._panelBox.get_preferred_height(width);
        this._panelContent.height = height;
        if (width === this._widgetWidth) return;
        this._widgetWidth = width;
        if (!this._panelContent.mapped) this._panelContent.natural_width = width;
        else {
            this._growEnd = GLib.get_monotonic_time() / 1000 + 180;
            this._panelContent.ease_property('natural-width', width,
                {duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    _growDelay() {
        return Math.max(0, Math.round((this._growEnd ?? 0) - GLib.get_monotonic_time() / 1000));
    }

    _syncParticipants(participants) {
        const ids = new Set(participants.map(p => p.id));
        for (const [id, row] of this._people) {
            if (!ids.has(id)) {
                row.item.destroy();
                this._people.delete(id);
            }
        }
        this._empty.visible = participants.length === 0;
        const ordered = [...participants].sort((a, b) =>
            Number(b.id === this._state.user?.id) - Number(a.id === this._state.user?.id));
        for (const [index, person] of ordered.entries()) {
            const self = person.id === this._state.user?.id;
            let row = this._people.get(person.id);
            if (!row) {
                const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false,
                    style_class: 'discord-voice-participant-row'});
                const column = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                const header = new St.BoxLayout({style_class: 'popup-menu-item popup-submenu-menu-item discord-voice-person',
                    reactive: true, track_hover: true});
                const disclosure = new St.Button({style_class: 'discord-voice-disclosure',
                    can_focus: true, toggle_mode: true, x_expand: true});
                const identity = new St.BoxLayout({style_class: 'discord-voice-identity', x_expand: true});
                disclosure.child = identity;
                const avatar = new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 28});
                const label = new St.Label({y_align: Clutter.ActorAlign.CENTER, x_expand: true});
                // The participant's own mic/sound state; the button next to it is only about whether we hear them.
                const status = new St.Icon({icon_size: 16, opacity: 150, visible: false,
                    y_align: Clutter.ActorAlign.CENTER});
                const mute = new St.Button({style_class: 'button discord-voice-control',
                    toggle_mode: true, can_focus: true, child: new St.Icon({icon_size: 16})});
                mute.connect('clicked', () => self
                    ? this._command('set-mute', mute.checked)
                    : this._command('set-user-mute', person.id, mute.checked));
                const arrow = new St.Icon({icon_name: 'pan-end-symbolic', style_class: 'popup-menu-arrow',
                    y_align: Clutter.ActorAlign.CENTER});
                arrow.set_pivot_point(0.5, 0.5);
                identity.add_child(avatar);
                identity.add_child(label);
                identity.add_child(status);
                identity.add_child(arrow);
                header.add_child(disclosure);
                header.add_child(mute);
                let deaf = null;
                if (self) {
                    deaf = new St.Button({style_class: 'button discord-voice-control',
                        toggle_mode: true, can_focus: true, child: new St.Icon({icon_size: 16})});
                    deaf.connect('clicked', () => this._command('set-deaf', deaf.checked));
                    header.add_child(deaf);
                }
                disclosure.connect('key-focus-in', () => header.add_style_pseudo_class('selected'));
                disclosure.connect('key-focus-out', () => header.remove_style_pseudo_class('selected'));
                column.add_child(header);
                const volume = this._volumeRow(self ? _('Microphone') : _('Volume'), self ? 100 : 200,
                    value => self ? this._command('set-mic-volume', value)
                        : this._command('set-user-volume', person.id, value));
                // Keep the rounded panel at full height; animate only its clipping area.
                const panel = new St.Bin({child: volume.item, x_expand: true,
                    y_align: Clutter.ActorAlign.START, style_class: 'popup-sub-menu discord-voice-reveal'});
                const reveal = new St.Widget({x_expand: true, layout_manager: new Clutter.FixedLayout(),
                    clip_to_allocation: true, visible: false, height: 0, opacity: 0});
                reveal.add_child(panel);
                panel.add_constraint(new Clutter.BindConstraint({source: reveal, coordinate: Clutter.BindCoordinate.WIDTH}));
                column.add_child(reveal);
                disclosure.connect('notify::checked', () => {
                    const expanded = disclosure.checked;
                    if (expanded) {
                        for (const other of this._people.values())
                            if (other.disclosure !== disclosure) other.disclosure.checked = false;
                    }
                    if (expanded) header.add_style_pseudo_class('checked');
                    row.animating = true;
                    this._syncParticipantScroll();
                    reveal.show();
                    const height = Math.round(panel.get_preferred_height(reveal.width)[1]);
                    easeHeight(reveal, {height: expanded ? height : 0, opacity: expanded ? 255 : 0,
                        duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => {
                            row.animating = false;
                            this._syncParticipantScroll();
                            if (disclosure.checked) reveal.height = height;
                            else {
                                reveal.hide();
                                header.remove_style_pseudo_class('checked');
                            }
                        }});
                    arrow.ease({rotation_angle_z: expanded ? 90 : 0,
                        duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                });
                item.add_child(column);
                row = {item, header, disclosure, arrow, reveal, panel, avatar, label, status, mute, deaf, volume, animating: false, avatarPath: ''};
                this._participants.addMenuItem(item);
                this._people.set(person.id, row);
            }
            this._participants.moveMenuItem(row.item, index + 1);
            row.mute.checked = Boolean(self ? this._state.voice?.mute || this._state.voice?.deaf : person.local_mute);
            // For others the button mutes them for us only, so it shows a speaker, not their microphone.
            row.mute.child.icon_name = self
                ? (row.mute.checked ? 'microphone-disabled-symbolic' : 'audio-input-microphone-symbolic')
                : (row.mute.checked ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic');
            const theirDeaf = !self && (person.deaf || person.self_deaf);
            const theirMute = !self && (person.mute || person.self_mute);
            row.status.visible = Boolean(theirDeaf || theirMute);
            if (row.status.visible) row.status.gicon = theirDeaf ? this._icons.deafFlat : this._icons.muteFlat;
            row.mute.accessible_name = self
                ? (row.mute.checked ? _('Microphone muted') : _('Microphone active'))
                : `${person.nick}: ${row.mute.checked ? _('unmute participant') : _('mute participant locally')}`;
            if (row.deaf) {
                row.deaf.checked = Boolean(this._state.voice?.deaf);
                row.deaf.child.icon_name = row.deaf.checked ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
                row.deaf.accessible_name = row.deaf.checked ? _('Deafened') : _('Sound active');
            }
            for (const button of [row.mute, row.deaf].filter(Boolean)) {
                button.reactive = Boolean(this._state.authenticated);
                button.can_focus = button.reactive;
            }
            const flags = [person.speaking ? _('speaking') : '',
                person.mute || person.self_mute ? _('mic off') : '',
                person.deaf || person.self_deaf ? _('sound off') : '',
                !self && person.local_mute ? _('muted for you') : ''].filter(Boolean);
            row.label.text = `${person.nick}${person.speaking ? ` · ${_('speaking')}` : ''}`;
            row.disclosure.accessible_name = `${person.nick}${flags.length ? ` · ${flags.join(', ')}` : ''}`;
            if (person.speaking)
                row.item.add_style_class_name('discord-voice-speaking');
            else
                row.item.remove_style_class_name('discord-voice-speaking');
            if (row.avatarPath !== person.avatar_path) {
                row.avatarPath = person.avatar_path;
                row.avatar.gicon = person.avatar_path
                    ? new Gio.FileIcon({file: Gio.File.new_for_path(person.avatar_path)})
                    : new Gio.ThemedIcon({name: 'avatar-default-symbolic'});
            }
            row.volume.sync(self ? this._state.voice?.input_volume ?? 100 : person.volume ?? 100);
        }
        this._syncParticipantScroll();
    }

    _syncParticipantScroll() {
        // Overlay scrollbars can flash over rounded corners while content height changes.
        this._participantsScroll.vscrollbar_policy = [...this._people.values()].some(row => row.animating)
            ? St.PolicyType.EXTERNAL : St.PolicyType.AUTOMATIC;
    }

    _syncChannels() {
        const favorites = this._state?.favorite_channels || [];
        const recent = this._state?.recent_channels || [];
        const key = JSON.stringify([favorites, recent, this._state?.authenticated, this._state?.channel?.id]);
        if (key === this._savedKey)
            return;
        this._savedKey = key;
        const favoriteIds = new Set(favorites.map(c => c.id));
        const channels = [...favorites, ...recent.filter(c => !favoriteIds.has(c.id))];
        this._recent.menu.removeAll();
        this._recent.setSensitive(channels.length > 0 && Boolean(this._state?.authenticated));
        for (const channel of channels) {
            const favorite = favoriteIds.has(channel.id);
            const label = `${favorite ? '★ ' : ''}${channel.name}${channel.guild_name ? ` · ${channel.guild_name}` : ''}`;
            const item = this._recent.menu.addAction(label, () => this._command('join-channel', channel.id));
            item.connect('activate', () => GObject.signal_stop_emission_by_name(item, 'activate'));
            if (channel.id === this._state?.channel?.id) item.setOrnament(PopupMenu.Ornament.CHECK);
            // Keep secondary clicks from activating the native primary-click action.
            item._clickGesture.required_button = Clutter.BUTTON_PRIMARY;
            const toggleFavorite = () => this._command(favorite ? 'unfavorite-channel' : 'favorite-channel', channel.id);
            const rightClick = new Clutter.ClickGesture({required_button: Clutter.BUTTON_SECONDARY});
            rightClick.connect('recognize', toggleFavorite);
            item.add_action(rightClick);
            const keys = new Clutter.KeyController();
            keys.connect('key-press', () => {
                const [, symbol] = keys.get_key();
                if (symbol !== Clutter.KEY_Menu) return Clutter.EVENT_PROPAGATE;
                toggleFavorite();
                return Clutter.EVENT_STOP;
            });
            item.add_action(keys);
            item.accessible_name = `${label} · ${favorite ? _('Favorite') : _('Not in favorites')}`;
            this._marquee(item);
        }
    }

    // Long names would widen the whole menu while the submenu is open; instead the label takes
    // the width it is given, ellipsized, and scrolls back and forth while the item is hovered or focused.
    _marquee(item) {
        const label = item.label;
        const clip = new St.Widget({x_expand: true, clip_to_allocation: true,
            layout_manager: new Clutter.FixedLayout(), y_align: Clutter.ActorAlign.CENTER});
        // Both, or Clutter aborts on natural < minimum.
        clip.min_width = 0;
        clip.natural_width = 0;
        item.replace_child(label, clip);
        clip.add_child(label);
        const fit = () => {
            label.remove_transition('translation-x');
            label.translation_x = 0;
            label.width = clip.width;
        };
        clip.connect('notify::width', () => { if (!item.active) fit(); });
        item.connect('notify::active', () => {
            if (!item.active) { fit(); return; }
            label.width = -1;
            const overflow = label.get_preferred_width(-1)[1] - clip.width;
            if (overflow <= 0) { fit(); return; }
            label.ease({translation_x: -overflow, delay: 600, duration: Math.max(800, overflow * 25),
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE, repeatCount: -1, autoReverse: true});
        });
    }

    disable() {
        this._bridge?.destroy();
        this._bridge = null;
        this._clearHold();
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._settings && this._settingsSignal) {
            this._settings.disconnect(this._settingsSignal);
            this._settingsSignal = 0;
        }
        this._overlay?.destroy();
        this._overlay = null;
        this._button?.destroy();
        this._button = null;
        this._panelBox = null;
        this._panelContent = null;
        this._icon = null;
        this._iconHolder = null;
        this._warnIcon = null;
        this._label = null;
        this._speakers = null;
        this._pin = null;
        this._heading = null;
        this._metrics = null;
        this._error = null;
        this._authorize = null;
        this._participantsScroll = null;
        this._participants = null;
        this._empty = null;
        this._recent = null;
        this._hangup = null;
        this._icons = null;
        this._people?.clear();
        this._people = null;
        this._avatars?.clear();
        this._avatars = null;
        this._held = null;
        this._settings = null;
        this._state = null;
    }
}
