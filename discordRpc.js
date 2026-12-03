// SPDX-License-Identifier: GPL-3.0-or-later
// GJS port of raycursive's MIT-licensed Noctalia Discord Voice bridge (see LICENSE).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');
Gio._promisify(Gio.IOStream.prototype, 'close_async');
Gio._promisify(Soup.Session.prototype, 'send_async');
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const CLIENT_ID = '207646673902501888';
const VOICE_EVENTS = ['VOICE_STATE_CREATE', 'VOICE_STATE_UPDATE', 'VOICE_STATE_DELETE', 'SPEAKING_START', 'SPEAKING_STOP'];
const WATCHDOG_INTERVAL = 5;
const POOR_PING = 250;
const POOR_SAMPLES = 2;
const FROZEN_MESSAGE = 'Discord is not responding; restore its window';
const GLOBAL_EVENTS = ['VOICE_CHANNEL_SELECT', 'VOICE_SETTINGS_UPDATE', 'VOICE_CONNECTION_STATUS'];
const now = () => Math.floor(Date.now() / 1000);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const file = path => Gio.File.new_for_path(path);
export const stateDirectory = () => GLib.build_filenamev([GLib.get_user_state_dir(), 'gnome-discord-voice']);
const avatarDirectory = () => GLib.build_filenamev([GLib.get_user_cache_dir(), 'gnome-discord-voice', 'avatars']);

export function normalizedVolume(value, fallback, maximum) {
    if (value === null || value === undefined || typeof value === 'boolean' || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(maximum, Math.round(number))) : fallback;
}

export function writePrivate(path, bytes) {
    const parent = file(path).get_parent();
    GLib.mkdir_with_parents(parent.get_path(), 0o700);
    parent.set_attribute_uint32('unix::mode', 0o700, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    file(path).replace_contents(bytes, null, false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    file(path).set_attribute_uint32('unix::mode', 0o600, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
}

export function readJson(path) {
    try {
        const [, contents] = file(path).load_contents(null);
        return JSON.parse(decoder.decode(contents));
    } catch (error) {
        if (error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND) || error instanceof SyntaxError || error instanceof TypeError)
            return null;
        throw error;
    }
}

export class Store {
    constructor() {
        this.tokenPath = `${stateDirectory()}/token.json`;
        this.channelPath = `${stateDirectory()}/channels.json`;
    }
    token() {
        const token = readJson(this.tokenPath)?.access_token;
        return typeof token === 'string' && token ? token : null;
    }
    saveToken(token) { writePrivate(this.tokenPath, encoder.encode(JSON.stringify({access_token: token}))); }
    clearToken() {
        try { file(this.tokenPath).delete(null); } catch (error) {
            if (!error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND)) throw error;
        }
    }
    channels() {
        const payload = readJson(this.channelPath);
        const recent = this.cleanChannels(payload?.recent);
        const favorites = this.cleanChannels(payload?.favorites ?? payload?.pinned);
        let mtime = 0;
        if (file(this.channelPath).query_exists(null))
            mtime = file(this.channelPath).query_info('time::modified', 0, null).get_attribute_uint64('time::modified');
        const base = Math.max(mtime, ...recent.concat(favorites).map(c => c.last_joined_time));
        for (const [i, c] of recent.entries()) c.last_joined_time ||= base - i;
        for (const [i, c] of favorites.entries())
            c.last_joined_time = recent.find(r => r.id === c.id)?.last_joined_time || c.last_joined_time || base - recent.length - i;
        return {recent, favorites};
    }
    cleanChannels(value) {
        const result = [];
        for (const c of Array.isArray(value) ? value : [value]) {
            if (!object(c) || !c.id || result.some(r => r.id === String(c.id))) continue;
            result.push({id: String(c.id), name: String(c.name || 'Voice channel'),
                guild_id: String(c.guild_id || ''), guild_name: String(c.guild_name || ''),
                last_joined_time: Number.isFinite(Number(c.last_joined_time)) ? Math.trunc(Number(c.last_joined_time)) : 0});
            if (result.length === 5) break;
        }
        return result;
    }
    saveChannels(recent, favorites) {
        writePrivate(this.channelPath, encoder.encode(JSON.stringify({
            recent: this.cleanChannels(recent), favorites: this.cleanChannels(favorites),
        })));
    }
}

export function candidatePaths() {
    const runtime = GLib.getenv('XDG_RUNTIME_DIR');
    const dirs = [];
    if (runtime) {
        dirs.push(runtime, `${runtime}/app/com.discordapp.Discord`, `${runtime}/snap.discord`);
        try {
            const children = file(runtime).enumerate_children('standard::name', 0, null);
            let info;
            while ((info = children.next_file(null))) {
                if (info.get_name().startsWith('snap.discord_')) dirs.push(`${runtime}/${info.get_name()}`);
            }
            children.close(null);
        } catch (_) { /* Other candidate directories remain available. */ }
    }
    if (GLib.getenv('SNAP_USER_DATA')) dirs.push(`${GLib.getenv('SNAP_USER_DATA')}/.config`);
    dirs.push(...['TMPDIR', 'TMP', 'TEMP'].map(v => GLib.getenv(v)).filter(Boolean), '/tmp');
    return [...new Set(dirs)].flatMap(dir => Array.from({length: 10}, (_, i) => `${dir}/discord-ipc-${i}`));
}

export class DiscordIPC {
    constructor(onEvent) {
        this.onEvent = onEvent;
        this.pending = new Map();
        this.cancel = new Gio.Cancellable();
        this.writeQueue = Promise.resolve();
        this.nonce = 0;
        this.connected = false;
        this.closed = new Promise(resolve => { this._closed = resolve; });
    }
    async connect(paths = candidatePaths()) {
        const client = new Gio.SocketClient({timeout: 5});
        for (const path of paths) {
            if (this.cancel.is_cancelled()) throw new Error('Stopped');
            if (!file(path).query_exists(null)) continue;
            let connection;
            try {
                connection = await client.connect_async(Gio.UnixSocketAddress.new(path), this.cancel);
                if (connection.get_socket().get_credentials().get_unix_user() !== new Gio.Credentials().get_unix_user())
                    throw new Error('Discord IPC belongs to another user');
                // SocketClient's connect timeout also affects reads; a quiet voice channel is valid.
                connection.get_socket().set_timeout(0);
                this.connection = connection;
                break;
            } catch (_) {
                if (connection) await connection.close_async(GLib.PRIORITY_DEFAULT, null);
            }
        }
        if (!this.connection) throw new Error('Discord desktop is not running');
        this.input = this.connection.get_input_stream();
        this.output = this.connection.get_output_stream();
        this.connected = true;
        const ready = new Promise((resolve, reject) => { this._ready = {resolve, reject}; });
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this.close(new Error('Discord handshake timed out'));
            return GLib.SOURCE_REMOVE;
        });
        this._readLoop().catch(error => this.close(error));
        try {
            await this.send(0, {v: 1, client_id: CLIENT_ID});
            await ready;
        } finally {
            // Removing an expired GLib source is invalid, so check before removing it.
            if (GLib.MainContext.default().find_source_by_id(timer)) GLib.source_remove(timer);
        }
    }
    async _exact(length) {
        const result = new Uint8Array(length);
        let offset = 0;
        while (offset < length) {
            const bytes = await this.input.read_bytes_async(length - offset, GLib.PRIORITY_DEFAULT, this.cancel);
            const chunk = bytes.get_data();
            if (!chunk.length) throw new Error('Discord IPC closed');
            result.set(chunk, offset);
            offset += chunk.length;
        }
        return result;
    }
    async _readLoop() {
        while (this.connected) {
            const header = new DataView((await this._exact(8)).buffer);
            const opcode = header.getUint32(0, true);
            const length = header.getUint32(4, true);
            if (length > 8 * 1024 * 1024) throw new Error('Discord RPC payload exceeds 8 MiB');
            const data = JSON.parse(decoder.decode(await this._exact(length)));
            if (!object(data)) throw new Error('Invalid Discord RPC payload');
            if (opcode === 2) throw new Error('Discord closed RPC');
            if (opcode === 3) { await this.send(4, data); continue; }
            if (opcode === 4) continue;
            if (opcode !== 1) throw new Error('Invalid Discord RPC opcode');
            if (this._ready) {
                if (data.evt !== 'READY') throw new Error('Discord did not return READY');
                this._ready.resolve();
                this._ready = null;
                continue;
            }
            const pending = this.pending.get(String(data.nonce));
            if (pending) {
                this.pending.delete(String(data.nonce));
                GLib.source_remove(pending.timer);
                if (data.evt === 'ERROR') {
                    const error = new Error(String(data.data?.message || 'Discord RPC error'));
                    error.rpc = true;
                    error.code = data.data?.code;
                    pending.reject(error);
                } else pending.resolve(data.data);
            } else if (data.cmd === 'DISPATCH' && typeof data.evt === 'string') {
                this.onEvent(data.evt, object(data.data) ? data.data : {});
            }
        }
    }
    send(opcode, payload) {
        const body = encoder.encode(JSON.stringify(payload));
        const frame = new Uint8Array(8 + body.length);
        const header = new DataView(frame.buffer);
        header.setUint32(0, opcode, true);
        header.setUint32(4, body.length, true);
        frame.set(body, 8);
        const write = this.writeQueue.then(() => {
            if (!this.connected) throw new Error('Discord IPC is not connected');
            return this.output.write_all_async(frame, GLib.PRIORITY_DEFAULT, this.cancel);
        });
        this.writeQueue = write.catch(() => {});
        return write;
    }
    request(cmd, args = {}, evt = null, timeout = cmd === 'AUTHORIZE' ? 120 : 10) {
        if (!this.connected) return Promise.reject(new Error('Discord IPC is not connected'));
        const nonce = String(++this.nonce);
        return new Promise((resolve, reject) => {
            const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
                this.pending.delete(nonce);
                reject(new Error(`${cmd}: Discord did not respond`));
                return GLib.SOURCE_REMOVE;
            });
            this.pending.set(nonce, {resolve, reject, timer});
            this.send(1, {cmd, args, nonce, ...(evt ? {evt} : {})}).catch(error => this.close(error));
        });
    }
    close(error = new Error('Discord IPC disconnected')) {
        this.connected = false;
        this.cancel.cancel();
        if (this._ready) { this._ready.reject(error); this._ready = null; }
        for (const pending of this.pending.values()) {
            GLib.source_remove(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        if (this.connection) {
            const connection = this.connection;
            this.connection = null;
            connection.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
        }
        this._closed();
    }
}

export class HttpClient {
    constructor() {
        this.session = new Soup.Session({timeout: 15, user_agent: 'GNOME-Discord-Voice'});
        this.cancel = new Gio.Cancellable();
    }
    async request(url, body = null, maximum = 65536) {
        const message = Soup.Message.new(body === null ? 'GET' : 'POST', url);
        message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        if (body !== null)
            message.set_request_body_from_bytes('application/json', new GLib.Bytes(encoder.encode(JSON.stringify(body))));
        const stream = await this.session.send_async(message, GLib.PRIORITY_DEFAULT, this.cancel);
        try {
            if (message.status_code !== 200) throw new Error(`HTTP ${message.status_code}`);
            const result = [];
            let total = 0;
            while (true) {
                const bytes = (await stream.read_bytes_async(Math.min(65536, maximum - total + 1), GLib.PRIORITY_DEFAULT, this.cancel)).get_data();
                if (!bytes.length) break;
                total += bytes.length;
                if (total > maximum) throw new Error('HTTP response exceeds size limit');
                result.push(bytes);
            }
            const all = new Uint8Array(total);
            let offset = 0;
            for (const bytes of result) { all.set(bytes, offset); offset += bytes.length; }
            return all;
        } finally { stream.close(null); }
    }
    async exchangeCode(code) {
        const bytes = await this.request('https://streamkit.discord.com/overlay/token', {code});
        const token = JSON.parse(decoder.decode(bytes))?.access_token;
        if (typeof token !== 'string' || !token) throw new Error('StreamKit returned no access token');
        return token;
    }
    destroy() { this.cancel.cancel(); this.session.abort(); }
}

export class DiscordVoiceBridge {
    constructor(emit) {
        this.emit = emit;
        this.store = new Store();
        const channels = this.store.channels();
        this.recent = channels.recent;
        this.favorites = channels.favorites;
        this.http = new HttpClient();
        this.revision = 0;
        this.avatars = new Map();
        this.stopped = false;
        this.authorizing = false;
        this.reset();
    }
    reset() {
        this.authenticated = false;
        this.user = {};
        this.channel = null;
        this.people = new Map();
        this.voice = {mute: false, deaf: false, input_volume: 100};
        this.connection = {state: 'DISCONNECTED', hostname: '', average_ping: 0, last_ping: 0, poor: false};
        this.badPings = 0;
        this.since = null;
        this.status = 'discord_unavailable';
        this.message = '';
        this.subscriptions = new Set();
        this.subscriptionQueue = Promise.resolve();
        this.eventQueue = Promise.resolve();
        this.counts = new Map();
        this.countRequests = new Set();
        this.frozen = false;
    }
    savedChannels(channels) {
        return channels.map(c => ({...c, participant_count: this.counts.get(c.id) || 0}));
    }
    snapshot() {
        if (this.stopped) return;
        this.emit({type: 'snapshot', revision: ++this.revision, status: this.status, status_message: this.message,
            authenticated: this.authenticated, user: this.user, channel: this.channel,
            recent_channels: this.savedChannels(this.recent), favorite_channels: this.savedChannels(this.favorites),
            participants: [...this.people.values()].map(({avatar_hash, ...p}) => p).sort((a, b) => a.nick.localeCompare(b.nick)),
            voice: this.voice, connection: this.connection, connected_since: this.since});
    }
    setStatus(status, message = '') { this.status = status; this.message = message; this.snapshot(); }
    async run() {
        let watchdog = 0;
        while (!this.stopped) {
            this.setStatus('connecting');
            const rpc = new DiscordIPC((event, data) => {
                this.eventQueue = this.eventQueue.then(async () => {
                    if (this.rpc === rpc && rpc.connected) await this.dispatch(event, data);
                }).catch(error => {
                    if (this.rpc === rpc) this.setStatus(this.status, error.message);
                });
            });
            this.rpc = rpc;
            try {
                await rpc.connect();
                const token = this.store.token();
                if (token) await this.authenticate(token, rpc);
                else this.setStatus('auth_required');
                watchdog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, WATCHDOG_INTERVAL, () => {
                    this.probe(rpc);
                    return GLib.SOURCE_CONTINUE;
                });
                await rpc.closed;
            } catch (error) {
                if (!this.stopped) this.message = error.message;
            } finally {
                if (watchdog) GLib.source_remove(watchdog);
                watchdog = 0;
                rpc.close();
                const message = this.message;
                this.reset();
                this.setStatus('discord_unavailable', message);
            }
            if (!this.stopped) await new Promise(resolve => {
                this.retryResolve = resolve;
                this.retry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                    this.retry = 0; resolve(); return GLib.SOURCE_REMOVE;
                });
            });
        }
    }
    // Discord's RPC server lives in its renderer, which stops (Wayland, minimized window) while the socket stays open.
    // Without this the last SPEAKING_START sticks and commands hang, so notice the silence and say so.
    async probe(rpc) {
        if (this.probing || !this.authenticated || this.rpc !== rpc) return;
        this.probing = true;
        try {
            const data = await rpc.request('GET_VOICE_SETTINGS', {}, null, WATCHDOG_INTERVAL);
            if (this.rpc !== rpc || !this.frozen) return;
            this.frozen = false;
            this.mergeVoice(data);
            this.setStatus(this.status);
        } catch (error) {
            if (error.rpc || this.rpc !== rpc || !rpc.connected || this.frozen) return;
            this.frozen = true;
            for (const person of this.people.values()) person.speaking = false;
            this.setStatus(this.status, FROZEN_MESSAGE);
        } finally { this.probing = false; }
    }
    async authenticate(token, rpc = this.rpc) {
        this.setStatus('authenticating');
        let response;
        try { response = await rpc.request('AUTHENTICATE', {access_token: token}); } catch (error) {
            if (!error.rpc) throw error;
            this.store.clearToken();
            this.setStatus('auth_required', 'Authorization expired; authorize Discord again');
            return;
        }
        if (this.stopped || this.rpc !== rpc) return;
        const user = response?.user || {};
        if (typeof user.id !== 'string' || !/^\d+$/.test(user.id)) throw new Error('Invalid Discord authentication response');
        this.store.saveToken(token);
        this.user = {id: String(user.id || ''), username: String(user.global_name || user.username || '')};
        this.authenticated = true;
        this.setStatus('ready');
        let warning = '';
        for (const event of GLOBAL_EVENTS) {
            try { await rpc.request('SUBSCRIBE', {}, event); } catch (error) {
                if (!error.rpc) throw error;
                warning = error.message;
            }
        }
        try { await this.refresh(); } catch (error) {
            if (!error.rpc) throw error;
            warning = error.message;
        }
        if (warning) this.setStatus('ready', warning);
    }
    async authorize() {
        if (!this.rpc?.connected) throw new Error('Start Discord desktop before authorizing');
        if (this.authorizing) return;
        this.authorizing = true;
        const rpc = this.rpc;
        this.setStatus('authorizing');
        try {
            const response = await rpc.request('AUTHORIZE', {client_id: CLIENT_ID,
                scopes: ['rpc', 'rpc.voice.read', 'rpc.voice.write'], prompt: 'none'});
            if (!response?.code || typeof response.code !== 'string') throw new Error('Authorization was not completed');
            const token = await this.http.exchangeCode(response.code);
            if (!this.stopped && this.rpc === rpc && rpc.connected) await this.authenticate(token, rpc);
        } catch (error) {
            if (this.rpc === rpc) this.setStatus('auth_required', error.message);
            throw error;
        } finally { this.authorizing = false; }
    }
    saveChannels() { this.store.saveChannels(this.recent, this.favorites); }
    remember() {
        if (!this.channel) return;
        this.recent = [{...this.channel}, ...this.recent.filter(c => c.id !== this.channel.id)].slice(0, 5);
        this.favorites = this.favorites.map(c => c.id === this.channel.id ? {...this.channel} : c);
        this.saveChannels();
    }
    async enter(data) {
        const rpc = this.rpc;
        if (!data?.id) return this.leave();
        const id = String(data.id);
        const previous = this.channel;
        const guildId = String(data.guild_id || '');
        this.channel = {id, name: String(data.name || 'Voice channel'), guild_id: guildId,
            guild_name: String(data.guild_name || [previous, ...this.favorites, ...this.recent].find(c => c?.guild_id === guildId && c.guild_name)?.guild_name || ''),
            last_joined_time: previous?.id === id ? previous.last_joined_time : now()};
        if (previous?.id !== id) this.since = now();
        this.people.clear();
        for (const person of Array.isArray(data.voice_states) ? data.voice_states : []) this.upsert(person);
        this.remember();
        this.snapshot();
        await this.syncSubscriptions();
        if (this.rpc !== rpc || this.stopped) return;
        if (guildId) {
            const guild = await rpc.request('GET_GUILD', {guild_id: guildId});
            if (this.channel?.id === id) {
                this.channel.guild_name = String(guild?.name || '');
                this.remember();
            }
        }
        this.mergeVoice(await rpc.request('GET_VOICE_SETTINGS'));
        this.snapshot();
    }
    async leave() {
        this.channel = null;
        this.people.clear();
        this.since = null;
        this.connection = {state: 'DISCONNECTED', hostname: '', average_ping: 0, last_ping: 0, poor: false};
        this.badPings = 0;
        this.snapshot();
        await this.syncSubscriptions();
    }
    async refresh() {
        const rpc = this.rpc;
        this.message = '';
        if (!this.authenticated) { this.snapshot(); return; }
        const data = await rpc.request('GET_SELECTED_VOICE_CHANNEL');
        if (this.rpc !== rpc || this.stopped) return;
        await this.enter(data);
        if (this.rpc !== rpc || this.stopped) return;
        this.mergeVoice(await rpc.request('GET_VOICE_SETTINGS'));
        this.snapshot();
    }
    mergeVoice(data) {
        this.voice = {mute: Boolean(data?.mute ?? this.voice.mute), deaf: Boolean(data?.deaf ?? this.voice.deaf),
            input_volume: normalizedVolume(data?.input?.volume, this.voice.input_volume, 100)};
    }
    async syncSubscriptions() {
        const rpc = this.rpc;
        const work = this.subscriptionQueue.catch(() => {}).then(async () => {
            if (!this.authenticated || this.rpc !== rpc || !rpc.connected) return;
            const desired = new Set();
            const ids = this.channel ? [this.channel.id] : [...new Set([...this.favorites, ...this.recent].map(c => c.id))];
            for (const id of ids)
                for (const event of this.channel ? VOICE_EVENTS : ['VOICE_STATE_CREATE', 'VOICE_STATE_DELETE']) desired.add(`${id}:${event}`);
            for (const key of [...this.subscriptions]) {
                if (desired.has(key)) continue;
                const [channel_id, event] = key.split(':');
                await rpc.request('UNSUBSCRIBE', {channel_id}, event);
                this.subscriptions.delete(key);
            }
            for (const key of desired) {
                if (this.subscriptions.has(key)) continue;
                const [channel_id, event] = key.split(':');
                await rpc.request('SUBSCRIBE', {channel_id}, event);
                this.subscriptions.add(key);
            }
            await this.refreshCounts();
        });
        this.subscriptionQueue = work;
        return work;
    }
    async refreshCounts() {
        const rpc = this.rpc;
        const requests = this.countRequests;
        if (!this.authenticated || this.channel) return;
        for (const id of new Set([...this.favorites, ...this.recent].map(c => c.id))) {
            if (requests.has(id)) continue;
            requests.add(id);
            try {
                const data = await rpc.request('GET_CHANNEL', {channel_id: id});
                if (this.rpc !== rpc || this.stopped) return;
                const ids = new Set((Array.isArray(data?.voice_states) ? data.voice_states : [])
                    .map(p => p?.user?.id || p?.user_id).filter(Boolean));
                this.counts.set(id, ids.size);
            } catch (_) {
                if (this.rpc !== rpc || this.stopped) return;
                this.counts.set(id, 0);
            } finally { requests.delete(id); }
        }
        this.snapshot();
    }
    upsert(data) {
        if (!object(data)) return;
        const user = data.user || {};
        const id = String(user.id || data.user_id || '');
        if (!id) return;
        const existing = this.people.get(id) || {};
        const username = String(user.global_name || user.username || existing.username || 'Unknown');
        const voice = data.voice_state || {};
        const hash = String(user.avatar || existing.avatar_hash || '');
        const person = {id, username, nick: String(data.nick || existing.nick || username), avatar_hash: hash,
            avatar_path: hash === existing.avatar_hash ? existing.avatar_path || '' : '',
            volume: normalizedVolume(data.volume, existing.volume ?? 100, 200),
            local_mute: Boolean(data.mute ?? existing.local_mute), speaking: Boolean(existing.speaking)};
        for (const key of ['mute', 'self_mute', 'deaf', 'self_deaf']) person[key] = Boolean(voice[key] ?? existing[key]);
        this.people.set(id, person);
        this.ensureAvatar(id, hash);
    }
    ensureAvatar(id, hash) {
        if (!/^\d+$/.test(id) || !/^(a_)?[a-f0-9]+$/.test(hash)) return;
        const destination = `${avatarDirectory()}/${id}-${hash}.png`;
        if (file(destination).query_exists(null)) { this.people.get(id).avatar_path = destination; return; }
        const key = `${id}:${hash}`;
        if (this.avatars.has(key)) return;
        const task = this.http.request(`https://cdn.discordapp.com/avatars/${id}/${hash}.png?size=64`, null, 2 * 1024 * 1024)
            .then(bytes => {
                if (this.stopped) return;
                writePrivate(destination, bytes);
                const person = this.people.get(id);
                if (person?.avatar_hash === hash) { person.avatar_path = destination; this.snapshot(); }
            }).catch(() => { /* Avatars are optional; keep the default icon on failure. */ })
            .finally(() => this.avatars.delete(key));
        this.avatars.set(key, task);
    }
    // Discord sends a ping sample every 5 s. Two bad ones in a row turn the warning on, so a lone spike
    // doesn't flash the widget; it clears only once the ping is well back, so it doesn't flicker at the edge.
    judgeConnection(state, last, average) {
        if (state === 'NO_ROUTE') {
            this.badPings = POOR_SAMPLES;
            return true;
        }
        // Connecting states pass by on every join; keep the verdict until real samples arrive.
        if (state !== 'VOICE_CONNECTED' || !last) return Boolean(this.connection.poor);
        // The call-long average alone misses a connection that was bad from the start, hence the floor.
        if (last >= POOR_PING || (average > 0 && last > 2 * average)) this.badPings++;
        else if (this.badPings < POOR_SAMPLES || !average || last < 1.5 * average) this.badPings = 0;
        return this.badPings >= POOR_SAMPLES;
    }
    async dispatch(event, data) {
        if (event === 'VOICE_CHANNEL_SELECT') {
            if (data.channel_id) await this.enter(await this.rpc.request('GET_SELECTED_VOICE_CHANNEL'));
            else await this.leave();
        } else if (event === 'VOICE_SETTINGS_UPDATE') this.mergeVoice(data);
        else if (event === 'VOICE_CONNECTION_STATUS') {
            const state = String(data.state || 'DISCONNECTED');
            const average = normalizedVolume(data.average_ping, 0, 2147483647);
            const last = normalizedVolume(data.last_ping, 0, 2147483647);
            this.connection = {state, hostname: String(data.hostname || ''), average_ping: average, last_ping: last,
                poor: this.judgeConnection(state, last, average)};
        } else if (VOICE_EVENTS.includes(event)) {
            if (data.channel_id && data.channel_id !== this.channel?.id) {
                if (!this.channel) await this.refreshCounts();
                return;
            }
            if (event === 'VOICE_STATE_CREATE' || event === 'VOICE_STATE_UPDATE') {
                if (this.channel) this.upsert(data); else await this.refreshCounts();
            } else if (event === 'VOICE_STATE_DELETE') {
                this.people.delete(String(data.user?.id || data.user_id || ''));
                if (!this.channel) await this.refreshCounts();
            } else {
                const person = this.people.get(String(data.user_id || ''));
                if (person) person.speaking = event === 'SPEAKING_START';
            }
        }
        this.snapshot();
    }
    async command(request) {
        if (!object(request) || typeof request.command !== 'string') throw new Error('Invalid command object');
        const name = request.command.replaceAll('-', '_');
        const {value, user_id} = request;
        if (name === 'shutdown') { this.destroy(); return; }
        if (name === 'authorize') return this.authorize();
        if (name === 'refresh') return this.refresh();
        if (!this.authenticated) throw new Error('Authorize Discord first');
        if (this.frozen) throw new Error(FROZEN_MESSAGE);
        this.message = '';
        if (name === 'set_mute' || name === 'set_deaf') {
            if (typeof value !== 'boolean') throw new Error('Expected a boolean');
            this.mergeVoice(await this.rpc.request('SET_VOICE_SETTINGS', {[name === 'set_mute' ? 'mute' : 'deaf']: value}));
        } else if (name === 'set_mic_volume' || name === 'set_user_volume' || name === 'set_user_mute') {
            const maximum = name === 'set_mic_volume' ? 100 : 200;
            if (name === 'set_user_mute') {
                if (typeof value !== 'boolean') throw new Error('Expected a boolean');
            } else if (!Number.isInteger(value) || value < 0 || value > maximum) throw new Error('Volume is out of range');
            if (name === 'set_mic_volume') this.mergeVoice(await this.rpc.request('SET_VOICE_SETTINGS', {input: {volume: value}}));
            else {
                if (!this.channel || !this.people.has(user_id) || user_id === this.user.id) throw new Error('Participant is not available for voice control');
                const data = await this.rpc.request('SET_USER_VOICE_SETTINGS', {user_id, [name === 'set_user_mute' ? 'mute' : 'volume']: value});
                const person = this.people.get(user_id);
                if (person) {
                    person.volume = normalizedVolume(data?.volume, name === 'set_user_volume' ? value : person.volume, 200);
                    person.local_mute = Boolean(data?.mute ?? person.local_mute);
                }
            }
        } else if (name === 'hang_up') {
            await this.enter(await this.rpc.request('SELECT_VOICE_CHANNEL', {channel_id: null}));
        } else if (['favorite_channel', 'unfavorite_channel', 'join_channel'].includes(name)) {
            const channel = [this.channel, ...this.favorites, ...this.recent].find(c => c?.id === value);
            if (!channel) throw new Error('Saved channel is no longer available');
            if (name === 'join_channel') {
                if (![...this.favorites, ...this.recent].some(c => c.id === value)) throw new Error('Channel is not saved');
                if (this.channel?.id === value) return;
                let data;
                try {
                    data = await this.rpc.request('SELECT_VOICE_CHANNEL', {channel_id: value});
                } catch (error) {
                    if (!error.rpc || error.code !== 5003) throw error;
                    // An explicit click on a saved channel approves moving from the current call.
                    data = await this.rpc.request('SELECT_VOICE_CHANNEL', {channel_id: value, force: true});
                }
                if (data?.id) await this.enter(data); else await this.refresh();
            } else {
                this.favorites = this.favorites.filter(c => c.id !== value);
                if (name === 'favorite_channel') this.favorites.unshift({...channel});
                this.favorites = this.favorites.slice(0, 5);
                this.saveChannels();
                await this.syncSubscriptions();
            }
        } else throw new Error(`Unknown command: ${name}`);
        this.snapshot();
    }
    destroy() {
        if (this.stopped) return;
        this.stopped = true;
        this.rpc?.close();
        this.http.destroy();
        if (this.retry) { GLib.source_remove(this.retry); this.retry = 0; }
        this.retryResolve?.();
    }
}
