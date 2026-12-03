// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

export class Bridge {
    constructor(path, onSnapshot, onError) {
        this._script = `${path}/discordBridge.js`;
        this._onSnapshot = onSnapshot;
        this._onError = onError;
        this._cancel = new Gio.Cancellable();
        this._stopped = false;
        this._retry = 0;
        this._watchdog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            if (this._process && GLib.get_monotonic_time() - this._lastLine > 20000000) {
                this._onError(_('Discord bridge is not responding. Restarting…'));
                this._process.force_exit();
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._start();
    }

    _start() {
        if (this._stopped)
            return;
        try {
            const process = Gio.Subprocess.new(
                ['gjs', '-m', this._script], Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
            this._process = process;
            this._writeQueue = Promise.resolve();
            this._lastLine = GLib.get_monotonic_time();
            const input = new Gio.DataInputStream({base_stream: process.get_stdout_pipe()});
            const read = () => input.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, result) => {
                try {
                    const [line] = stream.read_line_finish_utf8(result);
                    if (line === null || this._stopped) {
                        stream.close(null);
                        return;
                    }
                    this._lastLine = GLib.get_monotonic_time();
                    const event = JSON.parse(line);
                    if (event.type === 'snapshot')
                        this._onSnapshot(event);
                    else if (event.type === 'command_result' && event.ok === false)
                        this._onError(event.error || _('Command rejected'));
                    read();
                } catch (error) {
                    try { stream.close(null); } catch (_) { /* Already closed. */ }
                    if (!this._stopped) {
                        this._onError(_('Bridge error: %s').replace('%s', error.message));
                        process.force_exit();
                    }
                }
            });
            read();
            process.wait_async(null, (proc, result) => {
                try { proc.wait_finish(result); } catch (_) { /* Process already gone. */ }
                if (this._process === proc)
                    this._process = null;
                if (!this._stopped) {
                    this._onError(_('Discord bridge stopped. Reconnecting…'));
                    this._scheduleRestart();
                }
            });
        } catch (error) {
            this._onError(_('Failed to start GJS: %s').replace('%s', error.message));
            this._scheduleRestart();
        }
    }

    _scheduleRestart() {
        if (this._retry || this._stopped)
            return;
        this._retry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._retry = 0;
            this._start();
            return GLib.SOURCE_REMOVE;
        });
    }

    command(name, ...args) {
        if (this._stopped) return;
        const process = this._process;
        if (!process) {
            this._onError(_('Discord bridge is not running yet'));
            return;
        }
        const request = {command: name};
        if (name === 'set-user-volume' || name === 'set-user-mute') {
            request.user_id = args[0];
            request.value = args[1];
        } else if (args.length) request.value = args[0];
        const bytes = new TextEncoder().encode(`${JSON.stringify(request)}\n`);
        this._writeQueue = this._writeQueue.then(() => new Promise((resolve, reject) => {
            if (this._process !== process || this._stopped) { resolve(); return; }
            process.get_stdin_pipe().write_all_async(bytes, GLib.PRIORITY_DEFAULT, this._cancel, (stream, result) => {
                try { stream.write_all_finish(result); resolve(); } catch (error) { reject(error); }
            });
        })).catch(error => {
            if (!this._stopped) this._onError(error.message);
        });
    }

    destroy() {
        this._stopped = true;
        this._cancel.cancel();
        if (this._retry) {
            GLib.source_remove(this._retry);
            this._retry = 0;
        }
        if (this._watchdog) {
            GLib.source_remove(this._watchdog);
            this._watchdog = 0;
        }
        // GJS handles SIGTERM and closes the RPC connection without touching Discord.
        if (this._process) {
            this._process.send_signal(15);
            this._process = null;
        }
    }
}
