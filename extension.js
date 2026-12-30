/*
 * Display Sleep for GNOME Shell 47-51+
 * Adds a "Sleep Displays" quick button to the Quick Settings menu that puts all
 * monitors into deep DPMS sleep mode (PowerSaveMode = 3 / Off) via Mutter's
 * DisplayConfig D-Bus property, locks deep sleep against spurious non-physical
 * wakes, wakes displays ONLY on genuine physical mouse or physical keyboard
 * hardware input, syncs Quick Settings subtitle/accessible state, and writes an
 * atomic 0o600 runtime telemetry snapshot to $XDG_CACHE_HOME/display-sleep/status.json.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

export const DEEP_SLEEP_MODE = 3; // Mutter PowerSaveMode OFF (deep hardware DPMS sleep)
export const SLEEP_DELAY_MS = 650;
export const WAKE_ARM_DELAY_MS = 350;
export const WAKE_VERIFY_DELAY_MS = 300;
export const SPURIOUS_WAKE_RECHECK_MS = 150;
export const PHYSICAL_WAKE_GRACE_US = 2_500_000;

export const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
export const MIN_HOOK_TIMEOUT_MS = 200;
export const MAX_HOOK_TIMEOUT_MS = 120_000;
export const ALLOWED_HOOKS = new Set(['on-sleep', 'on-wake']);
export const TELEMETRY_SCHEMA_VERSION = 1;

// Cumulative pointer travel required within MOTION_WINDOW_US to count as intentional
// physical mouse movement (filters 1-3px high-DPI optical sensor micro-jitter).
export const MOTION_WAKE_THRESHOLD_PX = 16;
export const MOTION_WINDOW_US = 1_500_000;

// Linux input bus types (linux/input.h)
export const PHYSICAL_BUS_TYPES = new Set([
    0x0003, // BUS_USB (wired & 2.4GHz USB receivers)
    0x0005, // BUS_BLUETOOTH
    0x0011, // BUS_I8042 (PS/2 keyboards/touchpads)
    0x0018, // BUS_I2C (precision touchpads/keyboards)
    0x001c, // BUS_SPI
]);

export const IGNORED_DEVICE_PATTERNS = [
    /power button/i,
    /sleep button/i,
    /lid switch/i,
    /video bus/i,
    /pc speaker/i,
    /\bhda\b/i,
    /hd-audio/i,
    /hdmi\/dp/i,
    /system control$/i,
    /consumer control$/i,
    /ydotool/i,
    /virtual/i,
    /xtest/i,
];

const DISPLAY_CONFIG_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const DBUS_PROPS_IFACE = 'org.freedesktop.DBus.Properties';

function PosixUid() {
    try {
        const creds = new Gio.Credentials();
        return creds.get_unix_user();
    } catch {
        return 1000;
    }
}

export function isoTimestampNow() {
    try {
        const dt = GLib.DateTime.new_now_local();
        if (dt)
            return dt.format_iso8601() ?? new Date().toISOString();
    } catch {
        // Fallback below
    }
    return new Date().toISOString();
}

function sanitizeLogValue(value, seen = new Set(), depth = 0) {
    if (value === null || value === undefined)
        return value;
    if (typeof value === 'boolean' || typeof value === 'string')
        return value;
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'bigint')
        return value.toString();
    if (value instanceof Error || value instanceof GLib.Error)
        return value.message || String(value);
    if (depth >= 4)
        return '[max-depth]';
    if (typeof value === 'object') {
        if (typeof value.message === 'string' && typeof value.matches === 'function')
            return value.message || String(value);
        if (seen.has(value))
            return '[circular]';
        seen.add(value);
        try {
            if (Array.isArray(value))
                return value.map(item => sanitizeLogValue(item, seen, depth + 1));
            const out = {};
            for (const key of Object.keys(value)) {
                try {
                    out[key] = sanitizeLogValue(value[key], seen, depth + 1);
                } catch {
                    out[key] = '[unreadable]';
                }
            }
            return out;
        } finally {
            seen.delete(value);
        }
    }
    return String(value);
}

let _logSink = null;

export function setLogSink(fn) {
    _logSink = typeof fn === 'function' ? fn : null;
}

export function logStructured(level, event, fields = {}) {
    try {
        const normalizedLevel = level === 'error' || level === 'warn' ? level : 'info';
        const payload = {
            ts: isoTimestampNow(),
            level: normalizedLevel,
            event: String(event || 'unknown'),
        };
        if (fields && typeof fields === 'object') {
            for (const key of Object.keys(fields)) {
                if (key === 'ts' || key === 'level' || key === 'event')
                    continue;
                try {
                    payload[key] = sanitizeLogValue(fields[key]);
                } catch {
                    payload[key] = '[unreadable]';
                }
            }
        }
        const line = `[display-sleep] ${JSON.stringify(payload)}`;
        if (_logSink)
            _logSink(normalizedLevel, line);
        else if (normalizedLevel === 'error')
            console.error(line);
        else if (normalizedLevel === 'warn')
            console.warn(line);
        else
            console.log(line);
        return line;
    } catch {
        // Logging must never crash GNOME Shell
        try {
            console.error(`[display-sleep] {"level":"error","event":"log_failed","orig":"${String(event)}"}`);
        } catch {
            // Give up silently
        }
        return '';
    }
}

function isCancelledError(err) {
    if (!err)
        return false;
    try {
        if (typeof err.matches === 'function' && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return true;
    } catch {
        // Ignore
    }
    return err.code === Gio.IOErrorEnum?.CANCELLED;
}

export function getHookTimeoutMs() {
    const raw = GLib.getenv('DISPLAY_SLEEP_HOOK_TIMEOUT_MS');
    if (!raw || !/^\s*\d+\s*$/.test(raw))
        return DEFAULT_HOOK_TIMEOUT_MS;
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0)
        return DEFAULT_HOOK_TIMEOUT_MS;
    return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, parsed));
}

function getAbsoluteEnvDir(varName) {
    const raw = (GLib.getenv(varName) || '').trim();
    if (!raw || !GLib.path_is_absolute(raw))
        return '';
    return raw;
}

export function getPhysicalWakeStampPath() {
    const runtimeDir = getAbsoluteEnvDir('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-physical-wake']);
}

export function getSleepStatePath() {
    const runtimeDir = getAbsoluteEnvDir('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-sleep-state']);
}

export function getTelemetryDirPath() {
    const envCache = getAbsoluteEnvDir('XDG_CACHE_HOME');
    const cacheBase = envCache ||
        GLib.get_user_cache_dir() ||
        GLib.build_filenamev([GLib.get_home_dir(), '.cache']);
    return GLib.build_filenamev([cacheBase, 'display-sleep']);
}

export function getTelemetryStatusPath() {
    return GLib.build_filenamev([getTelemetryDirPath(), 'status.json']);
}

export function readTelemetrySnapshot() {
    try {
        const dir = getTelemetryDirPath();
        const target = getTelemetryStatusPath();
        if (GLib.file_test(dir, GLib.FileTest.IS_SYMLINK) || GLib.file_test(target, GLib.FileTest.IS_SYMLINK))
            return null;
        if (!GLib.file_test(target, GLib.FileTest.IS_REGULAR))
            return null;
        const [ok, bytes] = GLib.file_get_contents(target);
        if (!ok || !bytes)
            return null;
        const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return null;
        return parsed;
    } catch {
        return null;
    }
}

export function writeTelemetrySnapshot(snapshot) {
    try {
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
            logStructured('warn', 'telemetry_write_skipped', {reason: 'invalid_snapshot'});
            return false;
        }
        const serialized = JSON.stringify(snapshot, null, 2);
        if (typeof serialized !== 'string') {
            logStructured('warn', 'telemetry_write_skipped', {reason: 'invalid_snapshot'});
            return false;
        }

        const dir = getTelemetryDirPath();
        const target = getTelemetryStatusPath();

        if (GLib.file_test(dir, GLib.FileTest.IS_SYMLINK)) {
            logStructured('warn', 'telemetry_write_skipped', {reason: 'symlink_dir', path: dir});
            return false;
        }
        if (GLib.file_test(dir, GLib.FileTest.EXISTS) && !GLib.file_test(dir, GLib.FileTest.IS_DIR)) {
            logStructured('warn', 'telemetry_write_skipped', {reason: 'not_a_directory', path: dir});
            return false;
        }

        const rc = GLib.mkdir_with_parents(dir, 0o700);
        if (rc !== 0) {
            logStructured('warn', 'telemetry_write_failed', {reason: 'mkdir_failed', path: dir});
            return false;
        }

        try {
            const dirFile = Gio.File.new_for_path(dir);
            dirFile.set_attribute_uint32(
                'unix::mode',
                0o700,
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                null
            );
        } catch {
            // Best-effort directory permission tightening
        }

        if (GLib.file_test(target, GLib.FileTest.IS_SYMLINK)) {
            logStructured('warn', 'telemetry_write_skipped', {reason: 'symlink_target', path: target});
            return false;
        }

        const payload = `${serialized}\n`;
        if (typeof GLib.file_set_contents_full === 'function' && GLib.FileSetContentsFlags) {
            GLib.file_set_contents_full(
                target,
                payload,
                GLib.FileSetContentsFlags.CONSISTENT,
                0o600
            );
        } else {
            const file = Gio.File.new_for_path(target);
            const bytes = new TextEncoder().encode(payload);
            file.replace_contents(
                bytes,
                null,
                false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        }

        // Explicitly enforce 0600 even when overwriting a pre-existing looser-mode file
        // (GLib.file_set_contents_full preserves pre-existing POSIX mode bits on overwrite).
        try {
            const targetFile = Gio.File.new_for_path(target);
            targetFile.set_attribute_uint32(
                'unix::mode',
                0o600,
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                null
            );
        } catch (chmodErr) {
            logStructured('warn', 'telemetry_chmod_failed', {path: target, error: chmodErr});
        }
        return true;
    } catch (e) {
        logStructured('warn', 'telemetry_write_failed', {error: e});
        return false;
    }
}

export function formatWakeSourceLabel(source, deviceClass = null) {
    if (deviceClass === 'keyboard' || source === 'physical_key')
        return 'Keyboard';
    if (deviceClass === 'touchpad')
        return 'Touchpad';
    if (deviceClass === 'pointer' || source === 'physical_button' || source === 'physical_scroll' || source === 'physical_motion')
        return 'Mouse';
    if (source === 'external_physical_stamp' || deviceClass === 'external')
        return 'External';
    return 'Physical Input';
}

export function classifyDeviceClass(device) {
    const devType = device?.get_device_type?.() ?? -1;
    if (devType === Clutter.InputDeviceType.KEYBOARD_DEVICE)
        return 'keyboard';
    if (devType === Clutter.InputDeviceType.POINTER_DEVICE)
        return 'pointer';
    if (devType === Clutter.InputDeviceType.TOUCHPAD_DEVICE)
        return 'touchpad';
    return 'unknown';
}

export function unpackPowerSaveMode(val) {
    let cur = val;
    let depth = 0;
    while (cur instanceof GLib.Variant && depth < 8) {
        cur = cur.deep_unpack();
        depth++;
    }
    if (typeof cur !== 'number' && typeof cur !== 'bigint')
        return null;
    const num = Number(cur);
    return Number.isFinite(num) ? num : null;
}

function writeSleepState(state) {
    try {
        const path = getSleepStatePath();
        GLib.file_set_contents(path, `${state} ${isoTimestampNow()}\n`);
    } catch (e) {
        logStructured('error', 'sleep_state_write_failed', {state, error: e});
    }
}

function readAsciiFile(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return '';
        return new TextDecoder('utf-8').decode(bytes).trim();
    } catch {
        return '';
    }
}

function writePhysicalWakeStamp() {
    try {
        const nowUs = GLib.get_monotonic_time();
        GLib.file_set_contents(getPhysicalWakeStampPath(), `${nowUs} physical\n`);
    } catch (e) {
        logStructured('error', 'wake_stamp_write_failed', {error: e});
    }
}

export function hasRecentExternalPhysicalWake(sinceMonoUs) {
    const raw = readAsciiFile(getPhysicalWakeStampPath());
    if (!raw)
        return false;
    const stampUs = Number.parseInt(raw, 10);
    if (!Number.isFinite(stampUs))
        return false;
    const nowUs = GLib.get_monotonic_time();
    return stampUs >= sinceMonoUs && (nowUs - stampUs) <= PHYSICAL_WAKE_GRACE_US;
}

const DisplaySleepToggle = GObject.registerClass(
class DisplaySleepToggle extends QuickSettings.QuickToggle {
    _init() {
        super._init({
            title: 'Sleep Displays',
            subtitle: 'Deep DPMS Off',
            iconName: 'weather-clear-night-symbolic',
            toggleMode: false,
        });
        this.accessible_name = 'Sleep Displays — Deep DPMS Off';
    }

    syncState({state, wakeArmed, lastWake}) {
        let subtitle;
        let accessible;
        let checked = false;

        if (state === 'arming') {
            subtitle = 'Sleeping…';
            accessible = 'Sleep Displays — putting monitors into deep DPMS sleep';
            checked = true;
        } else if (state === 'sleeping') {
            subtitle = wakeArmed ? 'DPMS Off • Armed' : 'DPMS Off';
            accessible = wakeArmed
                ? 'Sleep Displays — displays asleep, physical wake armed'
                : 'Sleep Displays — displays asleep';
            checked = true;
        } else {
            subtitle = lastWake?.source
                ? `Last wake: ${formatWakeSourceLabel(lastWake.source, lastWake.device_class)}`
                : 'Deep DPMS Off';
            accessible = `Sleep Displays — ${subtitle}`;
            checked = false;
        }

        this.subtitle = subtitle;
        this.accessible_name = accessible;
        this.checked = checked;
    }
});

const DisplaySleepIndicator = GObject.registerClass(
class DisplaySleepIndicator extends QuickSettings.SystemIndicator {
    _init(onSleep) {
        super._init();
        this._cleanedUp = false;
        this._destroyId = 0;
        this._toggle = new DisplaySleepToggle();
        this._clickedId = this._toggle.connect('clicked', onSleep);
        this.quickSettingsItems.push(this._toggle);
        if (typeof this.connect === 'function')
            this._destroyId = this.connect('destroy', () => this._cleanup());
    }

    syncState(info) {
        this._toggle?.syncState(info);
    }

    _cleanup() {
        if (this._cleanedUp)
            return;
        this._cleanedUp = true;
        if (this._destroyId && typeof this.disconnect === 'function') {
            this.disconnect(this._destroyId);
            this._destroyId = 0;
        }
        if (this._toggle && this._clickedId) {
            this._toggle.disconnect(this._clickedId);
            this._clickedId = 0;
        }
        if (Array.isArray(this.quickSettingsItems)) {
            this.quickSettingsItems.forEach(item => item.destroy());
            this.quickSettingsItems.length = 0;
        }
        this._toggle = null;
    }

    destroy() {
        this._cleanup();
        super.destroy();
    }
});

export default class DisplaySleepExtension extends Extension {
    enable() {
        if (this._enabled)
            this.disable();

        this._enabled = true;
        this._cancellable = new Gio.Cancellable();
        this._timeoutId = 0;
        this._armWakeTimeoutId = 0;
        this._wakeVerifyTimeoutId = 0;
        this._reassertTimeoutId = 0;
        this._stageEventId = 0;
        this._propsSignalId = 0;
        this._armingSleep = false;
        this._sleeping = false;
        this._wakeArmed = false;
        this._powerSaveMode = 0;
        this._sleepStartedUs = 0;
        this._motionAccumPx = 0;
        this._lastMotionUs = 0;
        this._lastCoords = null;
        this._deviceCache = new Map();
        this._activeHooks = new Map();

        this._telemetry = this._initTelemetryFromDisk();

        this._propsSignalId = Gio.DBus.session.signal_subscribe(
            DISPLAY_CONFIG_BUS,
            DBUS_PROPS_IFACE,
            'PropertiesChanged',
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_BUS,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (!this._enabled)
                    return;
                this._onDisplayPropsChanged(params);
            }
        );

        this._indicator = new DisplaySleepIndicator(() => this._triggerSleep());
        Main.panel.statusArea.quickSettings?.addExternalIndicator(this._indicator);
        // Sync UI immediately, but defer disk persist until _syncInitialPowerSaveMode()
        // resolves so lock/unlock re-enable never clobbers an active 'sleeping' snapshot.
        this._syncUiAndTelemetry(false);
        this._syncInitialPowerSaveMode();
    }

    _initTelemetryFromDisk() {
        const nonNegInt = val => (Number.isSafeInteger(val) && val >= 0 ? val : 0);
        const optStr = val => (typeof val === 'string' && val.length > 0 ? val : null);
        const sanitizeHook = raw => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw))
                return null;
            return {
                event: optStr(raw.event),
                status: optStr(raw.status) ?? 'unknown',
                ok: typeof raw.ok === 'boolean' ? raw.ok : null,
                exit_code: Number.isSafeInteger(raw.exit_code) ? raw.exit_code : null,
                signal: Number.isSafeInteger(raw.signal) ? raw.signal : null,
                reason: optStr(raw.reason),
                duration_ms: (typeof raw.duration_ms === 'number' && Number.isFinite(raw.duration_ms)) ? raw.duration_ms : null,
                updated_at: optStr(raw.updated_at),
            };
        };

        const prior = readTelemetrySnapshot();
        this._priorPersistedState = optStr(prior?.state);
        const priorWake = (prior?.last_wake && typeof prior.last_wake === 'object' && !Array.isArray(prior.last_wake))
            ? prior.last_wake
            : null;
        const priorHooks = (prior?.hooks && typeof prior.hooks === 'object' && !Array.isArray(prior.hooks))
            ? prior.hooks
            : null;

        return {
            transitionCount: nonNegInt(prior?.transition_count),
            sleepCount: nonNegInt(prior?.sleep_count),
            wakeCount: nonNegInt(prior?.wake_count),
            spuriousWakesBlocked: nonNegInt(prior?.spurious_wakes_blocked),
            lastSleepAt: optStr(prior?.last_sleep_at),
            lastSleepSource: optStr(prior?.last_sleep_source),
            lastWake: {
                source: optStr(priorWake?.source),
                device_class: optStr(priorWake?.device_class),
                at: optStr(priorWake?.at),
            },
            hooks: {
                'on-sleep': sanitizeHook(priorHooks?.['on-sleep']),
                'on-wake': sanitizeHook(priorHooks?.['on-wake']),
            },
        };
    }

    disable() {
        this._enabled = false;

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        const wasArmingOnly = this._armingSleep && !this._sleeping;

        this._clearTimers();
        this._cleanupHooks();
        this._disconnectStageWatch();
        this._deviceCache?.clear();
        this._deviceCache = null;

        if (this._propsSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._propsSignalId);
            this._propsSignalId = 0;
        }

        // Never wake sleeping displays, write a physical wake stamp, or overwrite
        // sleeping telemetry with 'awake' in disable(): GNOME Shell calls disable()
        // during session-mode transitions and extension rebasing while monitors are asleep.
        // However, if we were only in the transient pre-sleep arming delay (monitors still on),
        // persist 'awake' so status.json is not left stuck at 'arming'.
        this._armingSleep = false;
        this._sleeping = false;
        this._wakeArmed = false;
        this._sleepStartedUs = 0;
        this._priorPersistedState = null;

        if (wasArmingOnly && this._telemetry)
            writeTelemetrySnapshot(this._buildTelemetrySnapshot());

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    _currentStateName() {
        if (this._sleeping)
            return 'sleeping';
        if (this._armingSleep)
            return 'arming';
        return 'awake';
    }

    _buildTelemetrySnapshot() {
        const state = this._currentStateName();
        return {
            schema_version: TELEMETRY_SCHEMA_VERSION,
            extension_version: this.metadata?.version ?? 8,
            state,
            sleeping: Boolean(this._sleeping),
            wake_armed: Boolean(this._wakeArmed),
            power_save_mode: this._powerSaveMode,
            updated_at: isoTimestampNow(),
            transition_count: this._telemetry.transitionCount,
            sleep_count: this._telemetry.sleepCount,
            wake_count: this._telemetry.wakeCount,
            spurious_wakes_blocked: this._telemetry.spuriousWakesBlocked,
            last_sleep_at: this._telemetry.lastSleepAt,
            last_sleep_source: this._telemetry.lastSleepSource,
            last_wake_at: this._telemetry.lastWake.at,
            last_wake: {
                source: this._telemetry.lastWake.source,
                device_class: this._telemetry.lastWake.device_class,
                at: this._telemetry.lastWake.at,
            },
            hooks: {
                'on-sleep': this._telemetry.hooks['on-sleep'] ? {...this._telemetry.hooks['on-sleep']} : null,
                'on-wake': this._telemetry.hooks['on-wake'] ? {...this._telemetry.hooks['on-wake']} : null,
            },
        };
    }

    _syncUiAndTelemetry(persist = true) {
        if (!this._enabled)
            return;
        const state = this._currentStateName();
        try {
            this._indicator?.syncState({
                state,
                sleeping: this._sleeping,
                wakeArmed: this._wakeArmed,
                lastWake: this._telemetry.lastWake,
            });
        } catch (e) {
            logStructured('warn', 'ui_sync_failed', {error: e});
        }
        if (persist)
            writeTelemetrySnapshot(this._buildTelemetrySnapshot());
    }

    _recordSleepTransition(source) {
        this._telemetry.transitionCount += 1;
        this._telemetry.sleepCount += 1;
        this._telemetry.lastSleepAt = isoTimestampNow();
        this._telemetry.lastSleepSource = source;
    }

    _recordWakeTransition(wakeInfo) {
        const ts = isoTimestampNow();
        this._telemetry.transitionCount += 1;
        this._telemetry.wakeCount += 1;
        this._telemetry.lastWake = {
            source: wakeInfo?.source ?? 'physical_input',
            device_class: wakeInfo?.device_class ?? 'unknown',
            at: ts,
        };
    }

    _recordHookTelemetry(hookName, fields) {
        if (!this._enabled || !ALLOWED_HOOKS.has(hookName) || !this._telemetry)
            return;
        this._telemetry.hooks[hookName] = {
            event: fields.event ?? null,
            status: fields.status ?? 'unknown',
            ok: fields.ok ?? null,
            exit_code: fields.exit_code ?? null,
            signal: fields.signal ?? null,
            reason: fields.reason ?? null,
            duration_ms: fields.duration_ms ?? null,
            updated_at: isoTimestampNow(),
        };
        this._syncUiAndTelemetry(true);
    }

    _clearTimer(key) {
        if (this[key]) {
            GLib.Source.remove(this[key]);
            this[key] = 0;
        }
    }

    _scheduleTimer(key, delayMs, callback) {
        this._clearTimer(key);
        if (!this._enabled)
            return;
        this[key] = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this[key] = 0;
            if (!this._enabled)
                return GLib.SOURCE_REMOVE;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimers() {
        for (const key of [
            '_timeoutId',
            '_armWakeTimeoutId',
            '_wakeVerifyTimeoutId',
            '_reassertTimeoutId',
        ]) {
            this._clearTimer(key);
        }
    }

    _cleanupHooks() {
        if (!this._activeHooks)
            return;
        for (const entry of this._activeHooks.values()) {
            if (entry.timeoutId) {
                GLib.Source.remove(entry.timeoutId);
                entry.timeoutId = 0;
            }
            try {
                entry.cancellable?.cancel();
            } catch {
                // Ignore cancellation cleanup errors
            }
        }
        this._activeHooks.clear();
    }

    _runUserHook(hookName, eventName) {
        if (!this._enabled)
            return false;

        if (!ALLOWED_HOOKS.has(hookName)) {
            logStructured('warn', 'hook_skipped', {
                hook: String(hookName),
                event: eventName,
                reason: 'invalid_hook_name',
            });
            return false;
        }

        try {
            const configDir = getAbsoluteEnvDir('XDG_CONFIG_HOME') ||
                GLib.get_user_config_dir() ||
                GLib.build_filenamev([GLib.get_home_dir(), '.config']);
            const hookPath = GLib.build_filenamev([configDir, 'display-sleep', hookName]);

            if (!GLib.file_test(hookPath, GLib.FileTest.EXISTS))
                return false;

            if (!GLib.file_test(hookPath, GLib.FileTest.IS_REGULAR)) {
                logStructured('warn', 'hook_skipped', {
                    hook: hookName,
                    event: eventName,
                    path: hookPath,
                    reason: 'not_regular_file',
                });
                this._recordHookTelemetry(hookName, {
                    event: eventName,
                    status: 'skipped',
                    ok: false,
                    reason: 'not_regular_file',
                    duration_ms: 0,
                });
                return false;
            }

            if (!GLib.file_test(hookPath, GLib.FileTest.IS_EXECUTABLE)) {
                logStructured('warn', 'hook_skipped', {
                    hook: hookName,
                    event: eventName,
                    path: hookPath,
                    reason: 'not_executable',
                });
                this._recordHookTelemetry(hookName, {
                    event: eventName,
                    status: 'skipped',
                    ok: false,
                    reason: 'not_executable',
                    duration_ms: 0,
                });
                return false;
            }

            if (this._activeHooks?.has(hookName)) {
                logStructured('warn', 'hook_skipped', {
                    hook: hookName,
                    event: eventName,
                    path: hookPath,
                    reason: 'already_running',
                });
                return false;
            }

            const ts = isoTimestampNow();
            const timeoutMs = getHookTimeoutMs();
            const launcher = Gio.SubprocessLauncher.new(Gio.SubprocessFlags.NONE);
            if (typeof launcher.set_stdin_file_path === 'function')
                launcher.set_stdin_file_path('/dev/null');
            launcher.setenv('DISPLAY_SLEEP_EVENT', String(eventName), true);
            launcher.setenv('DISPLAY_SLEEP_TIMESTAMP', ts, true);
            launcher.setenv('DISPLAY_SLEEP_STATE_FILE', getSleepStatePath(), true);
            launcher.setenv('DISPLAY_SLEEP_STATUS_FILE', getTelemetryStatusPath(), true);

            const proc = launcher.spawnv([hookPath, String(eventName), ts]);
            const startUs = GLib.get_monotonic_time();
            const hookCancellable = new Gio.Cancellable();

            const entry = {
                hookName,
                eventName,
                proc,
                cancellable: hookCancellable,
                timeoutId: 0,
                timedOut: false,
                startUs,
            };

            entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                entry.timeoutId = 0;
                entry.timedOut = true;
                const durationMs = Math.max(0, Math.round((GLib.get_monotonic_time() - entry.startUs) / 1000));
                logStructured('warn', 'hook_timeout', {
                    hook: hookName,
                    event: eventName,
                    timeout_ms: timeoutMs,
                    duration_ms: durationMs,
                });
                this._recordHookTelemetry(hookName, {
                    event: eventName,
                    status: 'timeout',
                    ok: false,
                    reason: 'timeout',
                    duration_ms: durationMs,
                });
                try {
                    proc.force_exit();
                } catch (killErr) {
                    logStructured('error', 'hook_force_exit_failed', {
                        hook: hookName,
                        event: eventName,
                        error: killErr,
                    });
                }
                return GLib.SOURCE_REMOVE;
            });

            this._activeHooks.set(hookName, entry);
            this._recordHookTelemetry(hookName, {
                event: eventName,
                status: 'running',
                ok: null,
            });
            logStructured('info', 'hook_started', {
                hook: hookName,
                event: eventName,
                path: hookPath,
                timeout_ms: timeoutMs,
            });

            proc.wait_async(hookCancellable, (source, res) => {
                if (entry.timeoutId) {
                    GLib.Source.remove(entry.timeoutId);
                    entry.timeoutId = 0;
                }
                if (this._activeHooks?.get(hookName) === entry)
                    this._activeHooks.delete(hookName);

                const durationMs = Math.max(0, Math.round((GLib.get_monotonic_time() - entry.startUs) / 1000));
                try {
                    source.wait_finish(res);
                } catch (err) {
                    if (isCancelledError(err))
                        return;
                    logStructured('error', 'hook_wait_failed', {
                        hook: hookName,
                        event: eventName,
                        duration_ms: durationMs,
                        error: err,
                    });
                    this._recordHookTelemetry(hookName, {
                        event: eventName,
                        status: 'error',
                        ok: false,
                        reason: sanitizeLogValue(err),
                        duration_ms: durationMs,
                    });
                    return;
                }

                if (entry.timedOut) {
                    logStructured('warn', 'hook_terminated', {
                        hook: hookName,
                        event: eventName,
                        reason: 'timeout',
                        duration_ms: durationMs,
                    });
                    this._recordHookTelemetry(hookName, {
                        event: eventName,
                        status: 'timeout',
                        ok: false,
                        reason: 'timeout',
                        duration_ms: durationMs,
                    });
                } else if (source.get_successful()) {
                    logStructured('info', 'hook_completed', {
                        hook: hookName,
                        event: eventName,
                        exit_code: 0,
                        duration_ms: durationMs,
                    });
                    this._recordHookTelemetry(hookName, {
                        event: eventName,
                        status: 'completed',
                        ok: true,
                        exit_code: 0,
                        duration_ms: durationMs,
                    });
                } else {
                    const exitCode = source.get_if_exited?.() ? source.get_exit_status() : null;
                    const termSig = source.get_if_signaled?.() ? source.get_term_sig() : null;
                    logStructured('error', 'hook_failed', {
                        hook: hookName,
                        event: eventName,
                        exit_code: exitCode,
                        signal: termSig,
                        duration_ms: durationMs,
                    });
                    this._recordHookTelemetry(hookName, {
                        event: eventName,
                        status: 'failed',
                        ok: false,
                        exit_code: exitCode,
                        signal: termSig,
                        duration_ms: durationMs,
                    });
                }
            });

            return true;
        } catch (e) {
            logStructured('error', 'hook_launch_failed', {
                hook: hookName,
                event: eventName,
                error: e,
            });
            this._recordHookTelemetry(hookName, {
                event: eventName,
                status: 'error',
                ok: false,
                reason: sanitizeLogValue(e),
                duration_ms: 0,
            });
            return false;
        }
    }

    _syncInitialPowerSaveMode() {
        if (!this._enabled)
            return;
        const cancellable = this._cancellable;
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DBUS_PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [DISPLAY_CONFIG_BUS, 'PowerSaveMode']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            cancellable,
            (conn, res) => {
                try {
                    const [rawVariant] = conn.call_finish(res).deep_unpack();
                    if (!this._enabled || !this._propsSignalId)
                        return;
                    const mode = unpackPowerSaveMode(rawVariant);
                    const priorState = this._priorPersistedState;
                    this._priorPersistedState = null;
                    if (mode === null) {
                        this._syncUiAndTelemetry(true);
                        return;
                    }
                    this._powerSaveMode = mode;
                    if (mode !== 0 && !this._sleeping) {
                        this._deviceCache?.clear();
                        this._armingSleep = false;
                        this._sleeping = true;
                        this._sleepStartedUs = GLib.get_monotonic_time();
                        if (priorState !== 'sleeping')
                            this._recordSleepTransition('attach');
                        if (mode !== DEEP_SLEEP_MODE)
                            this._setPowerSaveMode(DEEP_SLEEP_MODE);
                        this._armWakeWatch(true);
                    } else {
                        this._syncUiAndTelemetry(true);
                    }
                } catch (e) {
                    if (isCancelledError(e))
                        return;
                    this._priorPersistedState = null;
                    logStructured('error', 'initial_power_save_query_failed', {error: e});
                    this._syncUiAndTelemetry(true);
                }
            }
        );
    }

    _disconnectStageWatch() {
        if (this._stageEventId) {
            global.stage?.disconnect(this._stageEventId);
            this._stageEventId = 0;
        }
        this._wakeArmed = false;
        this._motionAccumPx = 0;
        this._lastMotionUs = 0;
        this._lastCoords = null;
    }

    _isPhysicalKeyboardOrMouse(device) {
        if (!device)
            return false;

        const devType = device.get_device_type?.() ?? -1;
        const allowedTypes = new Set([
            Clutter.InputDeviceType.KEYBOARD_DEVICE,
            Clutter.InputDeviceType.POINTER_DEVICE,
            Clutter.InputDeviceType.TOUCHPAD_DEVICE,
        ]);
        if (!allowedTypes.has(devType))
            return false;

        const name = device.get_device_name?.() ?? '';
        for (const pattern of IGNORED_DEVICE_PATTERNS) {
            if (pattern.test(name))
                return false;
        }

        const node = device.get_device_node?.() ?? '';
        if (!node || !node.startsWith('/dev/input/event'))
            return false;

        const cacheKey = `${node}\0${name}`;
        if (this._deviceCache?.has(cacheKey))
            return this._deviceCache.get(cacheKey);

        let isPhysical = false;
        try {
            const eventName = GLib.path_get_basename(node);
            const sysInputDir = GLib.getenv('DISPLAY_SLEEP_SYS_INPUT_DIR') || '/sys/class/input';
            const sysClassPath = GLib.build_filenamev([sysInputDir, eventName]);
            const resolved = GLib.file_read_link(sysClassPath) || '';
            if (!resolved.includes('/devices/virtual/')) {
                const phys = readAsciiFile(`${sysClassPath}/device/phys`);
                const busHex = readAsciiFile(`${sysClassPath}/device/id/bustype`);
                const busId = busHex ? Number.parseInt(busHex, 16) : (device.get_bus_type?.() ?? 0);
                if (phys && phys.toUpperCase() !== 'ALSA' && PHYSICAL_BUS_TYPES.has(busId))
                    isPhysical = true;
            }
        } catch (e) {
            logStructured('error', 'sysfs_inspect_failed', {node, error: e});
            return false;
        }

        this._deviceCache?.set(cacheKey, isPhysical);
        return isPhysical;
    }

    _classifyPhysicalWakeEvent(event) {
        const flags = event.get_flags?.() ?? 0;
        const syntheticFlag = Clutter.EventFlags?.FLAG_SYNTHETIC ?? 0;
        const repeatedFlag = Clutter.EventFlags?.FLAG_REPEATED ?? 0;
        if (syntheticFlag && (flags & syntheticFlag))
            return null;
        if (event.is_pointer_emulated?.())
            return null;

        const device = event.get_source_device?.();
        const eventType = event.type();
        switch (eventType) {
        case Clutter.EventType.KEY_PRESS: {
            if (repeatedFlag && (flags & repeatedFlag))
                return null;
            const keyCode = event.get_key_code?.() ?? 0;
            if (keyCode <= 0)
                return null;
            if (!this._isPhysicalKeyboardOrMouse(device))
                return null;
            return {source: 'physical_key', device_class: classifyDeviceClass(device)};
        }
        case Clutter.EventType.BUTTON_PRESS:
            if (!this._isPhysicalKeyboardOrMouse(device))
                return null;
            return {source: 'physical_button', device_class: classifyDeviceClass(device)};
        case Clutter.EventType.SCROLL:
            if (!this._isPhysicalKeyboardOrMouse(device))
                return null;
            return {source: 'physical_scroll', device_class: classifyDeviceClass(device)};
        case Clutter.EventType.MOTION: {
            if (!this._isPhysicalKeyboardOrMouse(device))
                return null;

            const nowUs = GLib.get_monotonic_time();
            if (nowUs - this._lastMotionUs > MOTION_WINDOW_US) {
                this._motionAccumPx = 0;
                this._lastCoords = null;
            }
            this._lastMotionUs = nowUs;

            let stepPx = 0;
            try {
                if (typeof event.get_coords === 'function') {
                    const [x, y] = event.get_coords();
                    if (Number.isFinite(x) && Number.isFinite(y)) {
                        if (this._lastCoords) {
                            const delta = Math.hypot(x - this._lastCoords[0], y - this._lastCoords[1]);
                            if (Number.isFinite(delta))
                                stepPx = delta;
                        }
                        this._lastCoords = [x, y];
                    }
                }
            } catch {
                // Ignore malformed motion coordinate queries
            }

            this._motionAccumPx += stepPx;
            if (this._motionAccumPx < MOTION_WAKE_THRESHOLD_PX)
                return null;
            return {source: 'physical_motion', device_class: classifyDeviceClass(device)};
        }
        default:
            return null;
        }
    }

    _isPhysicalWakeEvent(event) {
        return this._classifyPhysicalWakeEvent(event) !== null;
    }

    _onDisplayPropsChanged(params) {
        if (!this._enabled)
            return;
        try {
            const [, changed] = params.deep_unpack();
            if (!changed || !Object.prototype.hasOwnProperty.call(changed, 'PowerSaveMode'))
                return;
            const mode = unpackPowerSaveMode(changed.PowerSaveMode);
            if (mode === null)
                return;
            this._powerSaveMode = mode;
            if (mode === 0 && this._sleeping) {
                // Defer briefly so any simultaneous physical wake stamp or event settles first.
                this._scheduleTimer('_reassertTimeoutId', SPURIOUS_WAKE_RECHECK_MS, () => {
                    if (!this._sleeping)
                        return;

                    if (hasRecentExternalPhysicalWake(this._sleepStartedUs)) {
                        this._armingSleep = false;
                        this._sleeping = false;
                        this._powerSaveMode = 0;
                        this._clearTimers();
                        this._disconnectStageWatch();
                        this._recordWakeTransition({
                            source: 'external_physical_stamp',
                            device_class: 'external',
                        });
                        writeSleepState('awake');
                        this._syncUiAndTelemetry(true);
                        this._runUserHook('on-wake', 'wake');
                        return;
                    }

                    // Spurious non-physical wake: force monitors back into deep DPMS sleep.
                    this._telemetry.spuriousWakesBlocked += 1;
                    logStructured('info', 'spurious_wake_blocked', {
                        reassert_mode: DEEP_SLEEP_MODE,
                        spurious_wakes_blocked: this._telemetry.spuriousWakesBlocked,
                    });
                    this._setPowerSaveMode(DEEP_SLEEP_MODE);
                    this._syncUiAndTelemetry(true);
                });
            } else if (mode !== 0 && !this._sleeping) {
                // Attach to external display sleep (e.g. idle blanking) without firing on-sleep hook.
                this._deviceCache?.clear();
                this._armingSleep = false;
                this._sleeping = true;
                this._sleepStartedUs = GLib.get_monotonic_time();
                this._recordSleepTransition('external');
                if (mode !== DEEP_SLEEP_MODE)
                    this._setPowerSaveMode(DEEP_SLEEP_MODE);
                writeSleepState('sleeping');
                this._armWakeWatch(false);
                this._syncUiAndTelemetry(true);
            } else if (mode !== 0 && mode !== DEEP_SLEEP_MODE && this._sleeping) {
                // Upgrade shallow standby/suspend modes to deep hardware DPMS Off.
                this._setPowerSaveMode(DEEP_SLEEP_MODE);
            }
        } catch (e) {
            logStructured('error', 'props_changed_parse_failed', {error: e});
        }
    }

    _triggerSleep() {
        if (!this._enabled)
            return;

        const menu = Main.panel.statusArea.quickSettings?.menu;
        if (menu?.isOpen)
            menu.close();

        if (this._armingSleep || this._sleeping) {
            this._syncUiAndTelemetry(false);
            return;
        }

        this._clearTimers();
        this._disconnectStageWatch();
        this._deviceCache?.clear();
        this._armingSleep = true;
        this._syncUiAndTelemetry(true);

        // Wait briefly so pointer release and menu close do not immediately wake the displays.
        this._scheduleTimer('_timeoutId', SLEEP_DELAY_MS, () => {
            this._armingSleep = false;
            this._sleeping = true;
            this._sleepStartedUs = GLib.get_monotonic_time();
            this._setPowerSaveMode(DEEP_SLEEP_MODE, ok => {
                if (!this._enabled || !this._sleeping)
                    return;
                if (ok) {
                    this._powerSaveMode = DEEP_SLEEP_MODE;
                    this._recordSleepTransition('manual');
                    writeSleepState('sleeping');
                    this._syncUiAndTelemetry(true);
                    this._runUserHook('on-sleep', 'sleep');
                    this._armWakeWatch();
                } else {
                    this._sleeping = false;
                    this._syncUiAndTelemetry(true);
                }
            });
        });
    }

    _armWakeWatch(immediate = false) {
        this._clearTimer('_armWakeTimeoutId');
        if (!this._enabled)
            return;

        const connectStage = () => {
            if (!this._enabled || !this._sleeping)
                return;

            this._disconnectStageWatch();
            this._wakeArmed = true;
            this._stageEventId = global.stage.connect('captured-event', (_actor, event) => {
                if (!this._enabled || !this._sleeping || !this._wakeArmed)
                    return Clutter.EVENT_PROPAGATE;
                const wakeInfo = this._classifyPhysicalWakeEvent(event);
                if (wakeInfo)
                    this._wakeDisplays(wakeInfo);
                return Clutter.EVENT_PROPAGATE;
            });
            this._syncUiAndTelemetry(true);
        };

        if (immediate) {
            connectStage();
            return;
        }

        // Brief settle window so DPMS off transition jitter does not trigger immediate wake.
        this._scheduleTimer('_armWakeTimeoutId', WAKE_ARM_DELAY_MS, connectStage);
    }

    _wakeDisplays(wakeInfo = null) {
        if (!this._enabled)
            return;

        this._armingSleep = false;
        this._sleeping = false;
        this._powerSaveMode = 0;
        this._clearTimers();
        this._disconnectStageWatch();
        this._recordWakeTransition(wakeInfo);
        writePhysicalWakeStamp();
        writeSleepState('awake');
        this._syncUiAndTelemetry(true);
        this._runUserHook('on-wake', 'wake');

        this._setPowerSaveMode(0, ok => {
            if (!ok || !this._enabled || this._sleeping)
                return;
            this._scheduleTimer('_wakeVerifyTimeoutId', WAKE_VERIFY_DELAY_MS, () => {
                this._verifyAwake();
            });
        });

        if (Main.screenShield?.active) {
            if (Main.screenShield.locked)
                Main.screenShield._wakeUpScreen?.();
            else
                Main.screenShield.deactivate?.(false);
        }
    }

    _verifyAwake() {
        if (!this._enabled || this._sleeping)
            return;

        const cancellable = this._cancellable;
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DBUS_PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [DISPLAY_CONFIG_BUS, 'PowerSaveMode']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            cancellable,
            (conn, res) => {
                try {
                    const [rawVariant] = conn.call_finish(res).deep_unpack();
                    if (!this._enabled || this._sleeping)
                        return;
                    const mode = unpackPowerSaveMode(rawVariant);
                    if (mode !== null)
                        this._powerSaveMode = mode;
                    if (mode !== null && mode !== 0)
                        this._setPowerSaveMode(0);
                } catch (e) {
                    if (isCancelledError(e))
                        return;
                    logStructured('error', 'verify_power_save_failed', {error: e});
                }
            }
        );
    }

    _setPowerSaveMode(mode, onDone = null) {
        if (!this._enabled) {
            if (onDone)
                onDone(false);
            return;
        }
        const cancellable = this._cancellable;
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DBUS_PROPS_IFACE,
            'Set',
            new GLib.Variant('(ssv)', [
                DISPLAY_CONFIG_BUS,
                'PowerSaveMode',
                new GLib.Variant('i', mode),
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            cancellable,
            (conn, res) => {
                let ok = false;
                try {
                    conn.call_finish(res);
                    ok = true;
                    this._powerSaveMode = mode;
                } catch (e) {
                    if (isCancelledError(e))
                        return;
                    logStructured('error', 'set_power_save_failed', {mode, error: e});
                }
                if (!this._enabled)
                    return;
                if (onDone)
                    onDone(ok);
            }
        );
    }
}
