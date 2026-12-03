#!/usr/bin/gjs -m
// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GioUnix from 'gi://GioUnix?version=2.0';
import GLibUnix from 'gi://GLibUnix?version=2.0';
import {DiscordVoiceBridge} from './discordRpc.js';

const cancel = new Gio.Cancellable();
const output = new GioUnix.OutputStream({fd: 1, close_fd: false});
const input = new GioUnix.InputStream({fd: 0, close_fd: false});
const encoder = new TextEncoder();
let bridge;
const stop = () => { cancel.cancel(); bridge?.destroy(); };
const emit = event => {
    try { output.write_all(encoder.encode(`${JSON.stringify(event)}\n`), null); }
    catch (_) { stop(); }
};
const signals = [2, 15].map(signal => GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
    stop();
    return GLib.SOURCE_CONTINUE;
}));
const heartbeat = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
    emit({type: 'heartbeat'});
    return GLib.SOURCE_CONTINUE;
});

async function readCommands() {
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let buffer = new Uint8Array();
    try {
        while (!cancel.is_cancelled()) {
            const bytes = (await input.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, cancel)).get_data();
            if (!bytes.length) break;
            const combined = new Uint8Array(buffer.length + bytes.length);
            combined.set(buffer);
            combined.set(bytes, buffer.length);
            buffer = combined;
            if (buffer.length > 65536) throw new Error('Command exceeds size limit');
            let end;
            while ((end = buffer.indexOf(10)) >= 0) {
                const line = decoder.decode(buffer.slice(0, end));
                buffer = buffer.slice(end + 1);
                try {
                    const request = JSON.parse(line);
                    bridge.command(request).then(() => {
                        if (bridge.stopped) stop();
                    }).catch(error => {
                        if (!bridge.stopped) {
                            bridge.setStatus(bridge.status, error.message);
                            emit({type: 'command_result', ok: false, error: error.message});
                        }
                    });
                } catch (_) { emit({type: 'command_result', ok: false, error: 'Invalid command JSON'}); }
            }
        }
    } catch (error) {
        if (!cancel.is_cancelled()) emit({type: 'command_result', ok: false, error: error.message});
    } finally { stop(); }
}

try {
    bridge = new DiscordVoiceBridge(emit);
    await Promise.all([bridge.run(), readCommands()]);
} catch (_) {
    // Avoid logging RPC payloads, codes or tokens even during startup failure.
    printerr('Discord Voice: could not start the GJS bridge');
} finally {
    stop();
    for (const id of [...signals, heartbeat]) GLib.source_remove(id);
}
