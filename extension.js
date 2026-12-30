/*
 * Display Sleep for GNOME Shell 47-51+
 * Adds a "Sleep Displays" quick button to the Quick Settings menu that puts all
 * monitors into deep DPMS sleep mode (PowerSaveMode = 3 / Off) via Mutter's
 * DisplayConfig D-Bus property, locks deep sleep against spurious non-physical
 * wakes, and wakes displays ONLY on genuine physical mouse or physical keyboard
 * hardware input.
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

export function getPhysicalWakeStampPath() {
    const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-physical-wake']);
}

export function getSleepStatePath() {
    const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-sleep-state']);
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
            iconName: 'weather-clear-night-symbolic',
            toggleMode: false,
        });
    }
});

const DisplaySleepIndicator = GObject.registerClass(
class DisplaySleepIndicator extends QuickSettings.SystemIndicator {
    _init(onSleep) {
        super._init();
        this._toggle = new DisplaySleepToggle();
        this._clickedId = this._toggle.connect('clicked', onSleep);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        if (this._toggle && this._clickedId) {
            this._toggle.disconnect(this._clickedId);
            this._clickedId = 0;
        }
        if (Array.isArray(this.quickSettingsItems)) {
            this.quickSettingsItems.forEach(item => item.destroy());
            this.quickSettingsItems.length = 0;
        }
        this._toggle = null;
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
        this._sleeping = false;
        this._wakeArmed = false;
        this._sleepStartedUs = 0;
        this._motionAccumPx = 0;
        this._lastMotionUs = 0;
        this._lastCoords = null;
        this._deviceCache = new Map();
        this._activeHooks = new Map();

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
        this._syncInitialPowerSaveMode();
    }

    disable() {
        this._enabled = false;

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        this._clearTimers();
        this._cleanupHooks();
        this._disconnectStageWatch();
        this._deviceCache?.clear();
        this._deviceCache = null;

        if (this._propsSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._propsSignalId);
            this._propsSignalId = 0;
        }

        // Never wake sleeping displays or write a physical wake stamp in disable():
        // GNOME Shell calls disable() during session-mode transitions (e.g. ScreenShield
        // 'unlock-dialog' blanking/locking) and extension rebasing while monitors are asleep.
        this._sleeping = false;
        this._wakeArmed = false;
        this._sleepStartedUs = 0;

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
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
            const configDir = GLib.getenv('XDG_CONFIG_HOME') ||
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
                return false;
            }

            if (!GLib.file_test(hookPath, GLib.FileTest.IS_EXECUTABLE)) {
                logStructured('warn', 'hook_skipped', {
                    hook: hookName,
                    event: eventName,
                    path: hookPath,
                    reason: 'not_executable',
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
                    return;
                }

                if (entry.timedOut) {
                    logStructured('warn', 'hook_terminated', {
                        hook: hookName,
                        event: eventName,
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
                }
            });

            return true;
        } catch (e) {
            logStructured('error', 'hook_launch_failed', {
                hook: hookName,
                event: eventName,
                error: e,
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
                    if (mode === null)
                        return;
                    if (mode !== 0 && !this._sleeping) {
                        this._deviceCache?.clear();
                        this._sleeping = true;
                        this._sleepStartedUs = GLib.get_monotonic_time();
                        if (mode !== DEEP_SLEEP_MODE)
                            this._setPowerSaveMode(DEEP_SLEEP_MODE);
                        this._armWakeWatch(true);
                    }
                } catch (e) {
                    if (isCancelledError(e))
                        return;
                    logStructured('error', 'initial_power_save_query_failed', {error: e});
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

    _isPhysicalWakeEvent(event) {
        const flags = event.get_flags?.() ?? 0;
        const syntheticFlag = Clutter.EventFlags?.FLAG_SYNTHETIC ?? 0;
        const repeatedFlag = Clutter.EventFlags?.FLAG_REPEATED ?? 0;
        if (syntheticFlag && (flags & syntheticFlag))
            return false;
        if (event.is_pointer_emulated?.())
            return false;

        const eventType = event.type();
        switch (eventType) {
        case Clutter.EventType.KEY_PRESS: {
            if (repeatedFlag && (flags & repeatedFlag))
                return false;
            const keyCode = event.get_key_code?.() ?? 0;
            if (keyCode <= 0)
                return false;
            return this._isPhysicalKeyboardOrMouse(event.get_source_device?.());
        }
        case Clutter.EventType.BUTTON_PRESS:
        case Clutter.EventType.SCROLL:
            return this._isPhysicalKeyboardOrMouse(event.get_source_device?.());
        case Clutter.EventType.MOTION: {
            if (!this._isPhysicalKeyboardOrMouse(event.get_source_device?.()))
                return false;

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
            return this._motionAccumPx >= MOTION_WAKE_THRESHOLD_PX;
        }
        default:
            return false;
        }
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
            if (mode === 0 && this._sleeping) {
                // Defer briefly so any simultaneous physical wake stamp or event settles first.
                this._scheduleTimer('_reassertTimeoutId', SPURIOUS_WAKE_RECHECK_MS, () => {
                    if (!this._sleeping)
                        return;

                    if (hasRecentExternalPhysicalWake(this._sleepStartedUs)) {
                        this._sleeping = false;
                        this._clearTimers();
                        this._disconnectStageWatch();
                        writeSleepState('awake');
                        this._runUserHook('on-wake', 'wake');
                        return;
                    }

                    // Spurious non-physical wake: force monitors back into deep DPMS sleep.
                    logStructured('info', 'spurious_wake_blocked', {
                        reassert_mode: DEEP_SLEEP_MODE,
                    });
                    this._setPowerSaveMode(DEEP_SLEEP_MODE);
                });
            } else if (mode !== 0 && !this._sleeping) {
                // Attach to external display sleep (e.g. idle blanking) without firing on-sleep hook.
                this._deviceCache?.clear();
                this._sleeping = true;
                this._sleepStartedUs = GLib.get_monotonic_time();
                if (mode !== DEEP_SLEEP_MODE)
                    this._setPowerSaveMode(DEEP_SLEEP_MODE);
                writeSleepState('sleeping');
                this._armWakeWatch(false);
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

        this._clearTimers();
        this._disconnectStageWatch();
        this._deviceCache?.clear();

        // Wait briefly so pointer release and menu close do not immediately wake the displays.
        this._scheduleTimer('_timeoutId', SLEEP_DELAY_MS, () => {
            this._sleeping = true;
            this._sleepStartedUs = GLib.get_monotonic_time();
            this._setPowerSaveMode(DEEP_SLEEP_MODE, ok => {
                if (!this._enabled || !this._sleeping)
                    return;
                if (ok) {
                    writeSleepState('sleeping');
                    this._runUserHook('on-sleep', 'sleep');
                    this._armWakeWatch();
                } else {
                    this._sleeping = false;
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
                if (this._isPhysicalWakeEvent(event))
                    this._wakeDisplays();
                return Clutter.EVENT_PROPAGATE;
            });
        };

        if (immediate) {
            connectStage();
            return;
        }

        // Brief settle window so DPMS off transition jitter does not trigger immediate wake.
        this._scheduleTimer('_armWakeTimeoutId', WAKE_ARM_DELAY_MS, connectStage);
    }

    _wakeDisplays() {
        if (!this._enabled)
            return;

        this._sleeping = false;
        this._clearTimers();
        this._disconnectStageWatch();
        writePhysicalWakeStamp();
        writeSleepState('awake');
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
