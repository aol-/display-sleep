/*
 * Display Sleep for GNOME Shell 50/51+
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

const DEEP_SLEEP_MODE = 3; // Mutter PowerSaveMode OFF (deep hardware DPMS sleep)
const SLEEP_DELAY_MS = 650;
const WAKE_ARM_DELAY_MS = 350;
const WAKE_VERIFY_DELAY_MS = 300;
const SPURIOUS_WAKE_RECHECK_MS = 150;
const PHYSICAL_WAKE_GRACE_US = 2_500_000;

// Cumulative pointer travel required within MOTION_WINDOW_US to count as intentional
// physical mouse movement (filters 1-3px high-DPI optical sensor micro-jitter).
const MOTION_WAKE_THRESHOLD_PX = 16;
const MOTION_WINDOW_US = 1_500_000;

// Linux input bus types (linux/input.h)
const PHYSICAL_BUS_TYPES = new Set([
    0x0003, // BUS_USB (wired & 2.4GHz USB receivers)
    0x0005, // BUS_BLUETOOTH
    0x0011, // BUS_I8042 (PS/2 keyboards/touchpads)
    0x0018, // BUS_I2C (precision touchpads/keyboards)
    0x001c, // BUS_SPI
]);

const IGNORED_DEVICE_PATTERNS = [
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

function getPhysicalWakeStampPath() {
    const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-physical-wake']);
}

function getSleepStatePath() {
    const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') || `/run/user/${PosixUid()}`;
    return GLib.build_filenamev([runtimeDir, 'yuup-display-sleep-state']);
}

function unpackPowerSaveMode(val) {
    let cur = val;
    while (cur instanceof GLib.Variant)
        cur = cur.deep_unpack();
    if (typeof cur !== 'number' && typeof cur !== 'bigint')
        return null;
    const num = Number(cur);
    return Number.isFinite(num) ? num : null;
}

function isoTimestampNow() {
    const dt = GLib.DateTime.new_now_local();
    return dt ? (dt.format_iso8601() ?? '') : new Date().toISOString();
}

function writeSleepState(state) {
    try {
        GLib.file_set_contents(getSleepStatePath(), `${state} ${isoTimestampNow()}\n`);
    } catch (e) {
        console.error('[display-sleep] Failed to write sleep state:', e);
    }
}

function runUserHook(hookName, eventName) {
    try {
        const configDir = GLib.get_user_config_dir() ||
            GLib.build_filenamev([GLib.get_home_dir(), '.config']);
        const hookPath = GLib.build_filenamev([configDir, 'display-sleep', hookName]);
        if (!GLib.file_test(hookPath, GLib.FileTest.IS_EXECUTABLE))
            return;

        const ts = isoTimestampNow();
        const proc = Gio.Subprocess.new(
            [hookPath, eventName, ts],
            Gio.SubprocessFlags.NONE
        );
        proc.wait_async(null, (source, res) => {
            try {
                source.wait_finish(res);
            } catch (err) {
                console.error(`[display-sleep] Hook ${hookName} failed:`, err);
            }
        });
    } catch (e) {
        console.error(`[display-sleep] Failed to launch hook ${hookName}:`, e);
    }
}

function PosixUid() {
    try {
        const creds = new Gio.Credentials();
        return creds.get_unix_user();
    } catch {
        return 1000;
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
        console.error('[display-sleep] Failed to write physical wake stamp:', e);
    }
}

function hasRecentExternalPhysicalWake(sinceMonoUs) {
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
        this._toggle.connect('clicked', onSleep);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class DisplaySleepExtension extends Extension {
    enable() {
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

        this._propsSignalId = Gio.DBus.session.signal_subscribe(
            DISPLAY_CONFIG_BUS,
            DBUS_PROPS_IFACE,
            'PropertiesChanged',
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_BUS,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                this._onDisplayPropsChanged(params);
            }
        );

        this._indicator = new DisplaySleepIndicator(() => this._triggerSleep());
        Main.panel.statusArea.quickSettings?.addExternalIndicator(this._indicator);
        this._syncInitialPowerSaveMode();
    }

    disable() {
        this._clearTimers();
        this._disconnectStageWatch();
        this._deviceCache?.clear();

        if (this._propsSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._propsSignalId);
            this._propsSignalId = 0;
        }

        // Never wake sleeping displays or write a physical wake stamp in disable():
        // GNOME Shell calls disable() during session-mode transitions (e.g. ScreenShield
        // 'unlock-dialog' blanking/locking) and extension rebasing while monitors are asleep.
        this._sleeping = false;
        this._wakeArmed = false;

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    _syncInitialPowerSaveMode() {
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DBUS_PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [DISPLAY_CONFIG_BUS, 'PowerSaveMode']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    if (!this._propsSignalId)
                        return;
                    const [rawVariant] = conn.call_finish(res).deep_unpack();
                    const mode = unpackPowerSaveMode(rawVariant);
                    if (mode === null)
                        return;
                    if (mode !== 0 && !this._sleeping) {
                        this._sleeping = true;
                        this._sleepStartedUs = GLib.get_monotonic_time();
                        if (mode !== DEEP_SLEEP_MODE)
                            this._setPowerSaveMode(DEEP_SLEEP_MODE);
                        this._armWakeWatch(true);
                    }
                } catch (e) {
                    console.error('[display-sleep] Failed to query initial PowerSaveMode:', e);
                }
            }
        );
    }

    _clearTimers() {
        for (const key of [
            '_timeoutId',
            '_armWakeTimeoutId',
            '_wakeVerifyTimeoutId',
            '_reassertTimeoutId',
        ]) {
            if (this[key]) {
                GLib.Source.remove(this[key]);
                this[key] = 0;
            }
        }
    }

    _disconnectStageWatch() {
        if (this._stageEventId) {
            global.stage.disconnect(this._stageEventId);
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

        if (this._deviceCache.has(node))
            return this._deviceCache.get(node);

        let isPhysical = false;
        try {
            const eventName = GLib.path_get_basename(node);
            const sysClassPath = `/sys/class/input/${eventName}`;
            const resolved = GLib.file_read_link(sysClassPath) || '';
            if (!resolved.includes('/devices/virtual/')) {
                const phys = readAsciiFile(`${sysClassPath}/device/phys`);
                const busHex = readAsciiFile(`${sysClassPath}/device/id/bustype`);
                const busId = busHex ? Number.parseInt(busHex, 16) : (device.get_bus_type?.() ?? 0);
                if (phys && phys.toUpperCase() !== 'ALSA' && PHYSICAL_BUS_TYPES.has(busId))
                    isPhysical = true;
            }
        } catch (e) {
            console.error('[display-sleep] Failed to inspect input sysfs node:', e);
        }

        this._deviceCache.set(node, isPhysical);
        return isPhysical;
    }

    _isPhysicalWakeEvent(event) {
        const flags = event.get_flags?.() ?? 0;
        if (flags & Clutter.EventFlags.FLAG_SYNTHETIC)
            return false;
        if (event.is_pointer_emulated?.())
            return false;

        const eventType = event.type();
        switch (eventType) {
        case Clutter.EventType.KEY_PRESS: {
            if (flags & Clutter.EventFlags.FLAG_REPEATED)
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
                    if (this._lastCoords)
                        stepPx = Math.hypot(x - this._lastCoords[0], y - this._lastCoords[1]);
                    this._lastCoords = [x, y];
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
        try {
            const [, changed] = params.deep_unpack();
            if (!changed || !Object.prototype.hasOwnProperty.call(changed, 'PowerSaveMode'))
                return;
            const mode = unpackPowerSaveMode(changed.PowerSaveMode);
            if (mode === null)
                return;
            if (mode === 0 && this._sleeping) {
                // Defer briefly so any simultaneous physical wake stamp or event settles first.
                if (this._reassertTimeoutId)
                    GLib.Source.remove(this._reassertTimeoutId);

                this._reassertTimeoutId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT,
                    SPURIOUS_WAKE_RECHECK_MS,
                    () => {
                        this._reassertTimeoutId = 0;
                        if (!this._sleeping)
                            return GLib.SOURCE_REMOVE;

                        if (hasRecentExternalPhysicalWake(this._sleepStartedUs)) {
                            this._sleeping = false;
                            this._clearTimers();
                            this._disconnectStageWatch();
                            writeSleepState('awake');
                            runUserHook('on-wake', 'wake');
                            return GLib.SOURCE_REMOVE;
                        }

                        // Spurious non-physical wake: force monitors back into deep DPMS sleep.
                        console.log('[display-sleep] Blocked spurious non-physical wake; re-asserting PowerSaveMode=3');
                        this._setPowerSaveMode(DEEP_SLEEP_MODE);
                        return GLib.SOURCE_REMOVE;
                    }
                );
            } else if (mode !== 0 && !this._sleeping) {
                // Attach to external display sleep (e.g. idle blanking) without firing on-sleep hook.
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
            console.error('[display-sleep] Failed to parse PropertiesChanged:', e);
        }
    }

    _triggerSleep() {
        const menu = Main.panel.statusArea.quickSettings?.menu;
        if (menu?.isOpen)
            menu.close();

        this._clearTimers();
        this._disconnectStageWatch();
        this._deviceCache.clear();

        // Wait briefly so pointer release and menu close do not immediately wake the displays.
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SLEEP_DELAY_MS, () => {
            this._timeoutId = 0;
            this._sleeping = true;
            this._sleepStartedUs = GLib.get_monotonic_time();
            this._setPowerSaveMode(DEEP_SLEEP_MODE, ok => {
                if (ok) {
                    writeSleepState('sleeping');
                    runUserHook('on-sleep', 'sleep');
                    this._armWakeWatch();
                } else {
                    this._sleeping = false;
                }
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _armWakeWatch(immediate = false) {
        if (this._armWakeTimeoutId) {
            GLib.Source.remove(this._armWakeTimeoutId);
            this._armWakeTimeoutId = 0;
        }

        const connectStage = () => {
            if (!this._sleeping)
                return;

            this._disconnectStageWatch();
            this._wakeArmed = true;
            this._stageEventId = global.stage.connect('captured-event', (_actor, event) => {
                if (!this._sleeping || !this._wakeArmed)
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
        this._armWakeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_ARM_DELAY_MS, () => {
            this._armWakeTimeoutId = 0;
            connectStage();
            return GLib.SOURCE_REMOVE;
        });
    }

    _wakeDisplays() {
        this._sleeping = false;
        this._clearTimers();
        this._disconnectStageWatch();
        writePhysicalWakeStamp();
        writeSleepState('awake');
        runUserHook('on-wake', 'wake');

        this._setPowerSaveMode(0, ok => {
            if (!ok)
                return;
            this._wakeVerifyTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_VERIFY_DELAY_MS, () => {
                this._wakeVerifyTimeoutId = 0;
                this._verifyAwake();
                return GLib.SOURCE_REMOVE;
            });
        });

        if (Main.screenShield?.active) {
            if (Main.screenShield.locked)
                Main.screenShield._wakeUpScreen?.();
            else
                Main.screenShield.deactivate(false);
        }
    }

    _verifyAwake() {
        if (this._sleeping)
            return;

        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DBUS_PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [DISPLAY_CONFIG_BUS, 'PowerSaveMode']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    const [rawVariant] = conn.call_finish(res).deep_unpack();
                    const mode = unpackPowerSaveMode(rawVariant);
                    if (mode !== null && mode !== 0 && !this._sleeping)
                        this._setPowerSaveMode(0);
                } catch (e) {
                    console.error('[display-sleep] Failed to verify PowerSaveMode:', e);
                }
            }
        );
    }

    _setPowerSaveMode(mode, onDone = null) {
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
            null,
            (conn, res) => {
                let ok = false;
                try {
                    conn.call_finish(res);
                    ok = true;
                } catch (e) {
                    console.error('[display-sleep] Failed to set PowerSaveMode:', e);
                }
                if (onDone)
                    onDone(ok);
            }
        );
    }
}
