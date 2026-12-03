// SPDX-License-Identifier: GPL-3.0-or-later
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class DiscordVoicePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({title: _('Discord Voice Widget & Overlay'), icon_name: 'audio-headset-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: _('Discord Indicator'),
            description: _('Unofficial Discord voice indicator and fullscreen overlay for GNOME Shell. Version %s · GNOME 51.')
                .replace('%s', this.metadata['version-name']),
        });
        const alignment = new Adw.ComboRow({
            title: _('Panel alignment'),
            model: Gtk.StringList.new([_('Left'), _('Center'), _('Right')]),
        });
        settings.bind('panel-alignment', alignment, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(alignment);
        const position = new Adw.SpinRow({
            title: _('Widget order'),
            subtitle: _('0 — first on the left in the chosen panel section; a large number puts it at the end.'),
            adjustment: new Gtk.Adjustment({lower: 0, upper: 1000, step_increment: 1, page_increment: 1}),
            digits: 0,
        });
        settings.bind('panel-position', position, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(position);
        const avatars = new Adw.ComboRow({
            title: _('Participant avatars'),
            model: Gtk.StringList.new([_('Only while speaking'), _('Always')]),
        });
        settings.bind('avatar-display', avatars, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(avatars);
        const direction = new Adw.ComboRow({
            title: _('Icon reveal direction'),
            subtitle: _('Leftward — icons expand in place; Rightward — icons slide out with the widget edge.'),
            model: Gtk.StringList.new([_('Leftward'), _('Rightward')]),
        });
        settings.bind('reveal-direction', direction, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(direction);
        for (const [key, title] of [
            ['show-channel-name', _('Channel name in panel')],
            ['hide-when-disconnected', _('Hide indicator outside voice channel')],
            ['fullscreen-overlay', _('Overlay over fullscreen apps')],
        ]) {
            const row = new Adw.SwitchRow({title});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }
        const overlayPosition = new Adw.ComboRow({
            title: _('Overlay position'),
            model: Gtk.StringList.new([
                _('Top left'), _('Center left'), _('Bottom left'),
                _('Top right'), _('Center right'), _('Bottom right'),
                _('Top center'), _('Bottom center'),
            ]),
        });
        settings.bind('overlay-position', overlayPosition, 'selected', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('fullscreen-overlay', overlayPosition, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(overlayPosition);
        const overlayDisplay = new Adw.ComboRow({
            title: _('Overlay participants'),
            model: Gtk.StringList.new([_('Only while speaking'), _('Always')]),
        });
        settings.bind('overlay-display', overlayDisplay, 'selected', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('fullscreen-overlay', overlayDisplay, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(overlayDisplay);
        page.add(group);
        const info = new Adw.PreferencesGroup({
            title: _('Connection'),
            description: _('Launch desktop Discord, open the indicator menu, and click "Authorize Discord". '
                + 'Confirm the prompt in Discord. The token is stored locally with 0600 permissions '
                + 'and must be re-authorized once it expires.'),
        });
        page.add(info);
        window.add(page);
    }
}
