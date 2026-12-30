#!/usr/bin/env gjs -m
/*
 * Headless SpiderMonkey/GJS test suite for display-sleep@yuup.com
 * Runs strictly in an isolated /tmp workspace without touching live GNOME Shell,
 * user configs, or runtime state.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import system from 'system';

const decoder = new TextDecoder('utf-8');

function fail(msg) {
    throw new Error(msg);
}

function assert(cond, msg) {
    if (!cond)
        fail(`Assertion failed: ${msg}`);
}

function assertEq(actual, expected, msg) {
    if (actual !== expected)
        fail(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    assert(ok, `Failed to read ${path}`);
    return decoder.decode(bytes);
}

function writeText(path, text) {
    const parent = GLib.path_get_dirname(path);
    GLib.mkdir_with_parents(parent, 0o755);
    GLib.file_set_contents(path, text);
}

function chmodExe(path) {
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
    const mode = info.get_attribute_uint32('unix::mode');
    file.set_attribute_uint32('unix::mode', mode | 0o755, Gio.FileQueryInfoFlags.NONE, null);
}

function rmRf(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const ftype = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (ftype === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null
        );
        let childInfo;
        while ((childInfo = enumerator.next_file(null)) !== null)
            rmRf(GLib.build_filenamev([path, childInfo.get_name()]));
        enumerator.close(null);
    }
    file.delete(null);
}

function drainMainContext(maxMs = 600, stopWhen = null) {
    const ctx = GLib.MainContext.default();
    const deadlineUs = GLib.get_monotonic_time() + maxMs * 1000;
    while (GLib.get_monotonic_time() < deadlineUs) {
        while (ctx.pending())
            ctx.iteration(false);
        if (stopWhen && stopWhen())
            return true;
        GLib.usleep(10_000);
    }
    while (ctx.pending())
        ctx.iteration(false);
    return stopWhen ? Boolean(stopWhen()) : true;
}

// Resolve repo root relative to this test script
const scriptFile = Gio.File.new_for_uri(import.meta.url);
const testsDir = scriptFile.get_parent().get_path();
const repoRoot = scriptFile.get_parent().get_parent().get_path();
const tmpDir = GLib.dir_make_tmp('display-sleep-test-XXXXXX');

let passed = 0;
let failed = 0;

function runTest(name, fn) {
    try {
        fn();
        passed++;
        print(`  [PASS] ${name}`);
    } catch (err) {
        failed++;
        printerr(`  [FAIL] ${name}: ${err?.message ?? err}`);
        if (err?.stack)
            printerr(err.stack);
    }
}

try {
    // 1. Metadata contract check
    const metadata = JSON.parse(readText(GLib.build_filenamev([repoRoot, 'metadata.json'])));
    runTest('metadata.json schema & GNOME 47-51 contract', () => {
        assertEq(metadata.uuid, 'display-sleep@yuup.com', 'uuid');
        assert(typeof metadata.name === 'string' && metadata.name.length > 0, 'name non-empty');
        assert(typeof metadata.description === 'string' && metadata.description.length > 0, 'description non-empty');
        assert(Number.isInteger(metadata.version) && metadata.version >= 8, 'version >= 8');
        assert(Array.isArray(metadata['shell-version']), 'shell-version array');
        for (const v of ['47', '48', '49', '50', '51'])
            assert(metadata['shell-version'].includes(v), `shell-version includes ${v}`);
        assert(Array.isArray(metadata['session-modes']), 'session-modes array');
        assert(metadata['session-modes'].includes('user'), 'session-modes has user');
        assert(metadata['session-modes'].includes('unlock-dialog'), 'session-modes has unlock-dialog');
        assert(metadata.url === 'https://github.com/aol-/display-sleep', 'url matches repo');
    });

    // Build mock environment in /tmp so we import the REAL extension.js inside GJS SpiderMonkey
    const runtimeDir = GLib.build_filenamev([tmpDir, 'runtime']);
    const configDir = GLib.build_filenamev([tmpDir, 'config']);
    const cacheDir = GLib.build_filenamev([tmpDir, 'cache']);
    const sysInputDir = GLib.build_filenamev([tmpDir, 'sys_input']);
    GLib.mkdir_with_parents(runtimeDir, 0o700);
    GLib.mkdir_with_parents(GLib.build_filenamev([configDir, 'display-sleep']), 0o755);
    GLib.mkdir_with_parents(cacheDir, 0o700);
    GLib.mkdir_with_parents(sysInputDir, 0o755);

    // Setup mocked sysfs entries:
    // - event0: physical USB keyboard
    // - event1: physical USB mouse
    // - event2: virtual device (symlink containing /devices/virtual/)
    // - event3: ALSA jack device
    const usbKbdTarget = GLib.build_filenamev([tmpDir, 'sys_real', 'devices', 'pci0', 'usb1', 'input', 'event0']);
    writeText(GLib.build_filenamev([usbKbdTarget, 'device', 'phys']), 'usb-0000:00:14.0-1/input0\n');
    writeText(GLib.build_filenamev([usbKbdTarget, 'device', 'id', 'bustype']), '0003\n');
    Gio.File.new_for_path(GLib.build_filenamev([sysInputDir, 'event0'])).make_symbolic_link(usbKbdTarget, null);

    const usbMouseTarget = GLib.build_filenamev([tmpDir, 'sys_real', 'devices', 'pci0', 'usb1', 'input', 'event1']);
    writeText(GLib.build_filenamev([usbMouseTarget, 'device', 'phys']), 'usb-0000:00:14.0-2/input0\n');
    writeText(GLib.build_filenamev([usbMouseTarget, 'device', 'id', 'bustype']), '0003\n');
    Gio.File.new_for_path(GLib.build_filenamev([sysInputDir, 'event1'])).make_symbolic_link(usbMouseTarget, null);

    const virtualTarget = GLib.build_filenamev([tmpDir, 'sys_real', 'devices', 'virtual', 'input', 'event2']);
    writeText(GLib.build_filenamev([virtualTarget, 'device', 'phys']), 'virtual-0\n');
    writeText(GLib.build_filenamev([virtualTarget, 'device', 'id', 'bustype']), '0003\n');
    Gio.File.new_for_path(GLib.build_filenamev([sysInputDir, 'event2'])).make_symbolic_link(virtualTarget, null);

    const alsaTarget = GLib.build_filenamev([tmpDir, 'sys_real', 'devices', 'pci0', 'hda', 'input', 'event3']);
    writeText(GLib.build_filenamev([alsaTarget, 'device', 'phys']), 'ALSA\n');
    writeText(GLib.build_filenamev([alsaTarget, 'device', 'id', 'bustype']), '0003\n');
    Gio.File.new_for_path(GLib.build_filenamev([sysInputDir, 'event3'])).make_symbolic_link(alsaTarget, null);

    // Shared mock harness state placed on globalThis
    const harness = {
        env: {
            XDG_RUNTIME_DIR: runtimeDir,
            XDG_CONFIG_HOME: configDir,
            XDG_CACHE_HOME: cacheDir,
            DISPLAY_SLEEP_SYS_INPUT_DIR: sysInputDir,
            DISPLAY_SLEEP_HOOK_TIMEOUT_MS: '15000',
        },
        realTimeouts: false,
        nextFakeTimerId: 1000,
        activeTimers: new Map(), // id -> {delayMs, cb, real}
        activeDbusSubs: new Map(), // id -> cb
        nextDbusSubId: 1,
        pendingDbusCalls: [], // {method, params, cancellable, cb}
        autoResolveDbus: true,
        dbusPowerSaveMode: 0,
        dbusSetHistory: [],
        dbusFailNextSet: false,
        stageHandlers: new Map(), // id -> cb
        nextStageId: 1,
        toggleHandlers: new Map(), // id -> cb
        nextToggleId: 1,
        addedIndicators: [],
        menuOpen: false,
        menuClosedCount: 0,
        screenShield: {
            active: false,
            locked: false,
            wakeUpCalls: 0,
            deactivateCalls: 0,
            _wakeUpScreen() {
                this.wakeUpCalls++;
            },
            deactivate() {
                this.deactivateCalls++;
                this.active = false;
            },
        },
        logs: [],
        reset() {
            for (const [id, info] of this.activeTimers.entries()) {
                if (info.real)
                    GLib.Source.remove(id);
            }
            this.activeTimers.clear();
            this.activeDbusSubs.clear();
            this.pendingDbusCalls.length = 0;
            this.autoResolveDbus = true;
            this.realTimeouts = false;
            this.dbusPowerSaveMode = 0;
            this.dbusSetHistory.length = 0;
            this.dbusFailNextSet = false;
            this.stageHandlers.clear();
            this.toggleHandlers.clear();
            this.addedIndicators.length = 0;
            this.menuOpen = false;
            this.menuClosedCount = 0;
            this.screenShield.active = false;
            this.screenShield.locked = false;
            this.screenShield.wakeUpCalls = 0;
            this.screenShield.deactivateCalls = 0;
            this.logs.length = 0;
            for (const fname of ['yuup-display-physical-wake', 'yuup-display-sleep-state']) {
                const p = GLib.build_filenamev([runtimeDir, fname]);
                if (GLib.file_test(p, GLib.FileTest.EXISTS))
                    Gio.File.new_for_path(p).delete(null);
            }
            for (const hname of ['on-sleep', 'on-wake']) {
                const hp = GLib.build_filenamev([configDir, 'display-sleep', hname]);
                if (GLib.file_test(hp, GLib.FileTest.EXISTS))
                    rmRf(hp);
            }
            const cacheSub = GLib.build_filenamev([cacheDir, 'display-sleep']);
            if (GLib.file_test(cacheSub, GLib.FileTest.EXISTS) || GLib.file_test(cacheSub, GLib.FileTest.IS_SYMLINK))
                rmRf(cacheSub);
            this.env.XDG_CACHE_HOME = cacheDir;
        },
        fireTimer(id) {
            const entry = this.activeTimers.get(id);
            if (!entry)
                return false;
            this.activeTimers.delete(id);
            const keep = entry.cb();
            if (keep === GLib.SOURCE_CONTINUE)
                this.activeTimers.set(id, entry);
            return true;
        },
        fireAllFakeTimers() {
            const ids = [...this.activeTimers.keys()];
            for (const id of ids) {
                const entry = this.activeTimers.get(id);
                if (entry && !entry.real)
                    this.fireTimer(id);
            }
        },
        emitPropsChanged(mode) {
            const variant = new GLib.Variant('(sa{sv}as)', [
                'org.gnome.Mutter.DisplayConfig',
                {PowerSaveMode: new GLib.Variant('i', mode)},
                [],
            ]);
            for (const cb of [...this.activeDbusSubs.values()])
                cb(null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
                    'org.freedesktop.DBus.Properties', 'PropertiesChanged', variant);
        },
        emitStageEvent(event) {
            for (const cb of [...this.stageHandlers.values()])
                cb(null, event);
        },
        resolvePendingDbusCalls() {
            const calls = this.pendingDbusCalls.splice(0);
            for (const req of calls)
                req.complete();
        },
    };
    globalThis.__DS_HARNESS__ = harness;

    // Structured logs will be captured via extMod.setLogSink after import.

    // Mock global.stage
    globalThis.global = {
        stage: {
            connect(sig, cb) {
                if (sig !== 'captured-event')
                    throw new Error(`Unexpected stage signal: ${sig}`);
                const id = harness.nextStageId++;
                harness.stageHandlers.set(id, cb);
                return id;
            },
            disconnect(id) {
                if (!harness.stageHandlers.delete(id))
                    throw new Error(`Double or unknown stage disconnect: ${id}`);
            },
        },
    };

    // Write mock ESM modules into tmpDir/mocks
    const mocksDir = GLib.build_filenamev([tmpDir, 'mocks']);
    writeText(GLib.build_filenamev([mocksDir, 'clutter.mjs']), `
export default {
    EVENT_PROPAGATE: false,
    InputDeviceType: {
        KEYBOARD_DEVICE: 1,
        POINTER_DEVICE: 2,
        TOUCHPAD_DEVICE: 3,
        EXTENSION_DEVICE: 9,
    },
    EventType: {
        KEY_PRESS: 1,
        BUTTON_PRESS: 2,
        SCROLL: 3,
        MOTION: 4,
        ENTER: 5,
    },
    EventFlags: {
        NONE: 0,
        FLAG_SYNTHETIC: 1 << 0,
        FLAG_REPEATED: 1 << 1,
    },
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'gobject.mjs']), `
export default {
    registerClass(cls) {
        return cls;
    },
};
`);

    writeText(GLib.build_filenamev([mocksDir, 'extension.mjs']), `
export class Extension {
    constructor(meta) {
        this.metadata = meta || {uuid: 'display-sleep@yuup.com'};
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'quickSettings.mjs']), `
export class QuickToggle {
    constructor(props) {
        this._init(props);
    }
    _init(props = {}) {
        this.props = props;
        this.title = props.title ?? '';
        this.subtitle = props.subtitle ?? '';
        this.iconName = props.iconName ?? '';
        this.toggleMode = Boolean(props.toggleMode);
        this.checked = false;
        this.accessible_name = '';
        this.destroyed = false;
    }
    connect(sig, cb) {
        const h = globalThis.__DS_HARNESS__;
        const id = h.nextToggleId++;
        h.toggleHandlers.set(id, {sig, cb});
        return id;
    }
    disconnect(id) {
        const h = globalThis.__DS_HARNESS__;
        if (!h.toggleHandlers.delete(id))
            throw new Error('Unknown toggle disconnect: ' + id);
    }
    emitClicked() {
        const h = globalThis.__DS_HARNESS__;
        for (const entry of [...h.toggleHandlers.values()]) {
            if (entry.sig === 'clicked')
                entry.cb();
        }
    }
    destroy() {
        this.destroyed = true;
    }
}

export class SystemIndicator {
    constructor(...args) {
        this.quickSettingsItems = [];
        this.destroyed = false;
        this._indHandlers = new Map();
        this._nextIndId = 1;
        this._init(...args);
    }
    _init() {}
    connect(sig, cb) {
        const id = this._nextIndId++;
        this._indHandlers.set(id, {sig, cb});
        return id;
    }
    disconnect(id) {
        if (!this._indHandlers.delete(id))
            throw new Error('Unknown indicator disconnect: ' + id);
    }
    emit(sig) {
        for (const entry of [...this._indHandlers.values()]) {
            if (entry.sig === sig)
                entry.cb(this);
        }
    }
    destroy() {
        if (!this.destroyed) {
            this.destroyed = true;
            this.emit('destroy');
        }
    }
}
`);

    writeText(GLib.build_filenamev([mocksDir, 'main.mjs']), `
export const panel = {
    statusArea: {
        quickSettings: {
            get menu() {
                const h = globalThis.__DS_HARNESS__;
                return {
                    get isOpen() { return h.menuOpen; },
                    close() { h.menuOpen = false; h.menuClosedCount++; },
                };
            },
            addExternalIndicator(ind) {
                globalThis.__DS_HARNESS__.addedIndicators.push(ind);
            },
        },
    },
};

export const screenShield = new Proxy({}, {
    get(_t, prop) {
        const ss = globalThis.__DS_HARNESS__.screenShield;
        const val = ss[prop];
        return typeof val === 'function' ? val.bind(ss) : val;
    },
});
`);

    writeText(GLib.build_filenamev([mocksDir, 'glib.mjs']), `
import RealGLib from 'gi://GLib';

const WrappedSource = new Proxy(RealGLib.Source, {
    get(target, prop) {
        if (prop === 'remove') {
            return id => {
                const h = globalThis.__DS_HARNESS__;
                const entry = h.activeTimers.get(id);
                if (entry) {
                    h.activeTimers.delete(id);
                    if (entry.real)
                        return RealGLib.Source.remove(id);
                    return true;
                }
                return RealGLib.Source.remove(id);
            };
        }
        return target[prop];
    },
});

export default new Proxy(RealGLib, {
    get(target, prop) {
        if (prop === 'getenv') {
            return key => {
                const h = globalThis.__DS_HARNESS__;
                if (Object.prototype.hasOwnProperty.call(h.env, key))
                    return h.env[key];
                return RealGLib.getenv(key);
            };
        }
        if (prop === 'Source')
            return WrappedSource;
        if (prop === 'timeout_add') {
            return (priority, delayMs, cb) => {
                const h = globalThis.__DS_HARNESS__;
                if (h.realTimeouts) {
                    const id = RealGLib.timeout_add(priority, delayMs, () => {
                        const keep = cb();
                        if (keep === RealGLib.SOURCE_REMOVE || !keep)
                            h.activeTimers.delete(id);
                        return keep;
                    });
                    h.activeTimers.set(id, {delayMs, cb, real: true});
                    return id;
                }
                const id = h.nextFakeTimerId++;
                h.activeTimers.set(id, {delayMs, cb, real: false});
                return id;
            };
        }
        return target[prop];
    },
});
`);

    writeText(GLib.build_filenamev([mocksDir, 'gio.mjs']), `
import RealGio from 'gi://Gio';
import RealGLib from 'gi://GLib';

const mockSession = {
    signal_subscribe(_sender, _iface, _member, _path, _arg0, _flags, cb) {
        const h = globalThis.__DS_HARNESS__;
        const id = h.nextDbusSubId++;
        h.activeDbusSubs.set(id, cb);
        return id;
    },
    signal_unsubscribe(id) {
        const h = globalThis.__DS_HARNESS__;
        if (!h.activeDbusSubs.delete(id))
            throw new Error('Unknown D-Bus signal_unsubscribe: ' + id);
    },
    call(_bus, _path, _iface, method, params, _replyType, _flags, _timeout, cancellable, cb) {
        const h = globalThis.__DS_HARNESS__;
        const complete = () => {
            if (!cb)
                return;
            if (cancellable?.is_cancelled()) {
                const err = new RealGLib.Error(
                    RealGio.IOErrorEnum,
                    RealGio.IOErrorEnum.CANCELLED,
                    'Operation was cancelled'
                );
                cb({call_finish() { throw err; }}, {});
                return;
            }
            if (method === 'Get') {
                const resVariant = new RealGLib.Variant('(v)', [
                    new RealGLib.Variant('i', h.dbusPowerSaveMode),
                ]);
                cb({call_finish() { return resVariant; }}, {});
                return;
            }
            if (method === 'Set') {
                const [, , valVar] = params.deep_unpack();
                let mode = valVar;
                while (mode instanceof RealGLib.Variant)
                    mode = mode.deep_unpack();
                if (h.dbusFailNextSet) {
                    h.dbusFailNextSet = false;
                    cb({call_finish() { throw new Error('Simulated D-Bus Set failure'); }}, {});
                    return;
                }
                h.dbusPowerSaveMode = mode;
                h.dbusSetHistory.push(mode);
                cb({call_finish() { return new RealGLib.Variant('()', []); }}, {});
                return;
            }
            cb({call_finish() { return new RealGLib.Variant('()', []); }}, {});
        };

        if (h.autoResolveDbus)
            complete();
        else
            h.pendingDbusCalls.push({method, params, cancellable, complete});
    },
};

export default new Proxy(RealGio, {
    get(target, prop) {
        if (prop === 'DBus')
            return {session: mockSession};
        return target[prop];
    },
});
`);

    // Rewrite real extension.js imports to our /tmp mocks and load it in SpiderMonkey!
    const rawExtSource = readText(GLib.build_filenamev([repoRoot, 'extension.js']));
    const rewrittenExtSource = rawExtSource
        .replace("'gi://Clutter'", `'file://${mocksDir}/clutter.mjs'`)
        .replace("'gi://Gio'", `'file://${mocksDir}/gio.mjs'`)
        .replace("'gi://GLib'", `'file://${mocksDir}/glib.mjs'`)
        .replace("'gi://GObject'", `'file://${mocksDir}/gobject.mjs'`)
        .replace("'resource:///org/gnome/shell/extensions/extension.js'", `'file://${mocksDir}/extension.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/main.js'", `'file://${mocksDir}/main.mjs'`)
        .replace("'resource:///org/gnome/shell/ui/quickSettings.js'", `'file://${mocksDir}/quickSettings.mjs'`);

    const patchedExtPath = GLib.build_filenamev([tmpDir, 'extension.patched.mjs']);
    writeText(patchedExtPath, rewrittenExtSource);

    const extMod = await import(`file://${patchedExtPath}`);
    const DisplaySleepExtension = extMod.default;
    const Clutter = (await import(`file://${mocksDir}/clutter.mjs`)).default;
    extMod.setLogSink((level, line) => {
        harness.logs.push({level, line});
    });

    function makeDevice({type, name, node, busType = 0x0003}) {
        return {
            get_device_type: () => type,
            get_device_name: () => name,
            get_device_node: () => node,
            get_bus_type: () => busType,
        };
    }

    function makeEvent({type, flags = 0, emulated = false, keyCode = 30, device = null, coords = [0, 0]}) {
        return {
            type: () => type,
            get_flags: () => flags,
            is_pointer_emulated: () => emulated,
            get_key_code: () => keyCode,
            get_source_device: () => device,
            get_coords: () => coords,
        };
    }

    // 2. unpackPowerSaveMode tests
    runTest('unpackPowerSaveMode handles Variant, nested Variant, numbers, BigInt, invalid inputs', () => {
        assertEq(extMod.unpackPowerSaveMode(new GLib.Variant('i', 3)), 3, 'GLib.Variant(i, 3)');
        assertEq(extMod.unpackPowerSaveMode(new GLib.Variant('v', new GLib.Variant('u', 2))), 2, 'nested Variant');
        assertEq(extMod.unpackPowerSaveMode(0), 0, 'plain 0');
        assertEq(extMod.unpackPowerSaveMode(3n), 3, 'BigInt 3n');
        assertEq(extMod.unpackPowerSaveMode('3'), null, 'string rejected');
        assertEq(extMod.unpackPowerSaveMode(NaN), null, 'NaN rejected');
        assertEq(extMod.unpackPowerSaveMode(null), null, 'null rejected');
        assertEq(extMod.unpackPowerSaveMode(undefined), null, 'undefined rejected');
    });

    // 3. Structured logging safety guard
    runTest('logStructured produces valid JSON and never throws on circular/throwing fields', () => {
        harness.reset();
        const circular = {a: 1};
        circular.self = circular;
        const evil = {};
        Object.defineProperty(evil, 'boom', {
            enumerable: true,
            get() { throw new Error('getter explosion'); },
        });
        const line = extMod.logStructured('warn', 'test_event', {
            circular,
            evil,
            err: new Error('boom msg'),
            gerr: new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED, 'glib boom'),
            big: 123n,
        });
        assert(line.startsWith('[display-sleep] '), 'prefixed');
        const parsed = JSON.parse(line.slice('[display-sleep] '.length));
        assertEq(parsed.level, 'warn', 'level');
        assertEq(parsed.event, 'test_event', 'event');
        assertEq(parsed.circular.self, '[circular]', 'circular handled');
        assertEq(parsed.evil.boom, '[unreadable]', 'throwing getter handled');
        assertEq(parsed.err, 'boom msg', 'Error serialized');
        assertEq(parsed.gerr, 'glib boom', 'GLib.Error serialized safely without WeakSet crash');
        assertEq(parsed.big, '123', 'BigInt serialized');
    });

    // 4. Signal & GLib.Source zero-leak audit across enable/disable/lock transitions
    runTest('zero leaked signals/timers on enable -> sleep -> disable (lock transition preserves sleep)', () => {
        harness.reset();
        const ext = new DisplaySleepExtension();
        ext.enable();
        assertEq(harness.activeDbusSubs.size, 1, '1 dbus sub');
        assertEq(harness.toggleHandlers.size, 1, '1 toggle clicked signal');
        assertEq(harness.addedIndicators.length, 1, '1 indicator added');

        // Trigger sleep via toggle click
        harness.menuOpen = true;
        ext._indicator._toggle.emitClicked();
        assertEq(harness.menuClosedCount, 1, 'menu closed on click');
        assertEq(harness.activeTimers.size, 1, 'sleep delay timer active');

        // Fire sleep delay -> sets PowerSaveMode=3 and schedules arm wake timer
        harness.fireAllFakeTimers();
        assertEq(harness.dbusPowerSaveMode, 3, 'PowerSaveMode set to 3');
        assertEq(harness.activeTimers.size, 1, 'arm wake timer active');

        // Fire arm wake timer -> connects stage captured-event
        harness.fireAllFakeTimers();
        assertEq(harness.stageHandlers.size, 1, 'stage captured-event connected');
        assertEq(harness.activeTimers.size, 0, 'no pending timers after arming');

        // Trigger a spurious wake reassert timer right before disable
        harness.emitPropsChanged(0);
        assertEq(harness.activeTimers.size, 1, 'reassert timer pending');

        // Call disable() while sleeping with pending timer + active stage signal
        const setsBeforeDisable = harness.dbusSetHistory.length;
        ext.disable();

        assertEq(harness.activeTimers.size, 0, 'zero leaked GLib timers after disable');
        assertEq(harness.stageHandlers.size, 0, 'zero leaked stage signals after disable');
        assertEq(harness.activeDbusSubs.size, 0, 'zero leaked D-Bus subscriptions after disable');
        assertEq(harness.toggleHandlers.size, 0, 'zero leaked toggle signals after disable');
        assertEq(harness.dbusSetHistory.length, setsBeforeDisable, 'disable MUST NOT set PowerSaveMode=0');
        assert(!GLib.file_test(GLib.build_filenamev([runtimeDir, 'yuup-display-physical-wake']), GLib.FileTest.EXISTS),
            'disable MUST NOT write physical wake stamp');

        // Second enable/disable cycle cleanly attaches to active deep sleep
        ext.enable();
        assertEq(ext._sleeping, true, 're-attached to PowerSaveMode=3 on enable');
        assertEq(harness.stageHandlers.size, 1, 'wake watch immediately armed on attach');
        ext.disable();
        assertEq(harness.activeTimers.size, 0, 'zero timers after 2nd disable');
        assertEq(harness.stageHandlers.size, 0, 'zero stage signals after 2nd disable');
        assertEq(harness.activeDbusSubs.size, 0, 'zero dbus subs after 2nd disable');
        assertEq(harness.toggleHandlers.size, 0, 'zero toggle signals after 2nd disable');
    });

    // 5. In-flight async D-Bus calls cancelled cleanly on disable()
    runTest('in-flight async D-Bus callbacks cancelled on disable() leak zero timers/signals', () => {
        harness.reset();
        harness.autoResolveDbus = false;
        harness.dbusPowerSaveMode = 3;

        const ext = new DisplaySleepExtension();
        ext.enable();
        assertEq(harness.pendingDbusCalls.length, 1, 'initial Get in flight');

        // Trigger sleep delay and wake before initial Get completes, then disable while Set is in-flight
        ext._sleeping = true;
        ext._setPowerSaveMode(0, ok => {
            if (ok)
                ext._scheduleTimer('_wakeVerifyTimeoutId', 300, () => {});
        });
        assertEq(harness.pendingDbusCalls.length, 2, 'Get + Set in flight');

        ext.disable();
        // Now resolve all previously in-flight D-Bus callbacks after disable()
        harness.resolvePendingDbusCalls();

        assertEq(harness.activeTimers.size, 0, 'post-disable D-Bus callbacks scheduled 0 timers');
        assertEq(harness.stageHandlers.size, 0, 'post-disable D-Bus callbacks connected 0 stage signals');
        assertEq(harness.dbusSetHistory.length, 0, 'cancelled Set was not applied');
    });

    // 6. Physical input filtering, micro-jitter rejection, spurious wake re-assertion, ScreenShield dismiss
    runTest('physical keyboard/mouse wake filtering & spurious wake blocking', () => {
        harness.reset();
        const ext = new DisplaySleepExtension();
        ext.enable();

        // Enter sleep
        ext._indicator._toggle.emitClicked();
        harness.fireAllFakeTimers(); // sleep delay
        harness.fireAllFakeTimers(); // arm wake
        assertEq(ext._sleeping, true, 'sleeping');
        assertEq(ext._wakeArmed, true, 'wake armed');

        const usbKbd = makeDevice({type: Clutter.InputDeviceType.KEYBOARD_DEVICE, name: 'Keychron K2', node: '/dev/input/event0'});
        const usbMouse = makeDevice({type: Clutter.InputDeviceType.POINTER_DEVICE, name: 'Logitech G Pro', node: '/dev/input/event1'});
        const virtDev = makeDevice({type: Clutter.InputDeviceType.KEYBOARD_DEVICE, name: 'Virtual Kbd', node: '/dev/input/event2'});
        const alsaDev = makeDevice({type: Clutter.InputDeviceType.KEYBOARD_DEVICE, name: 'HDMI/DP pcm=3', node: '/dev/input/event3'});
        const powerBtn = makeDevice({type: Clutter.InputDeviceType.KEYBOARD_DEVICE, name: 'Power Button', node: '/dev/input/event0'});

        // Rejected events: synthetic, emulated, repeated key, virtual sysfs, ALSA, Power Button, 5px micro-jitter
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, flags: Clutter.EventFlags.FLAG_SYNTHETIC, device: usbKbd}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, emulated: true, device: usbKbd}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, flags: Clutter.EventFlags.FLAG_REPEATED, device: usbKbd}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, device: virtDev}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, device: alsaDev}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, device: powerBtn}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [100, 100]}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [104, 102]}));
        assertEq(ext._sleeping, true, 'non-physical and micro-jitter events keep displays asleep');

        // Spurious external PowerSaveMode=0 without physical wake stamp -> re-asserts PowerSaveMode=3
        harness.dbusPowerSaveMode = 0;
        harness.emitPropsChanged(0);
        harness.fireAllFakeTimers();
        assertEq(ext._sleeping, true, 'spurious wake blocked');
        assertEq(harness.dbusPowerSaveMode, 3, 're-asserted PowerSaveMode=3');

        // Genuine intentional mouse movement (>= 16px cumulative) wakes displays & wakes ScreenShield
        harness.screenShield.active = true;
        harness.screenShield.locked = true;
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [125, 102]}));
        assertEq(ext._sleeping, false, 'physical >=16px mouse motion wakes displays');
        assertEq(harness.dbusPowerSaveMode, 0, 'PowerSaveMode restored to 0');
        assertEq(harness.screenShield.wakeUpCalls, 1, 'locked ScreenShield woken');
        assert(GLib.file_test(GLib.build_filenamev([runtimeDir, 'yuup-display-physical-wake']), GLib.FileTest.EXISTS),
            'physical wake stamp written');

        ext.disable();
    });

    // 7. Real /tmp Hook execution: success, non-zero failure, validation, timeout kill, overlap guard, disable cleanup
    runTest('real /tmp hooks: success, non-zero exit, validation, overlap guard, timeout force_exit & disable cleanup', () => {
        harness.reset();
        harness.realTimeouts = true;

        const ext = new DisplaySleepExtension();
        ext.enable();

        const hookDir = GLib.build_filenamev([configDir, 'display-sleep']);
        const markerFile = GLib.build_filenamev([tmpDir, 'hook-marker.txt']);

        // (a) Invalid hook name rejected
        assertEq(ext._runUserHook('../evil', 'sleep'), false, 'path traversal hook name rejected');
        assert(harness.logs.some(l => l.line.includes('"event":"hook_skipped"') && l.line.includes('"reason":"invalid_hook_name"')),
            'invalid_hook_name logged');

        // (b) Non-executable hook skipped cleanly
        const onSleepPath = GLib.build_filenamev([hookDir, 'on-sleep']);
        writeText(onSleepPath, '#!/bin/sh\necho hi\n');
        assertEq(ext._runUserHook('on-sleep', 'sleep'), false, 'non-executable hook skipped');
        assert(harness.logs.some(l => l.line.includes('"reason":"not_executable"')), 'not_executable logged');

        // (c) Directory with hook name skipped cleanly
        const onWakePath = GLib.build_filenamev([hookDir, 'on-wake']);
        GLib.mkdir_with_parents(onWakePath, 0o755);
        assertEq(ext._runUserHook('on-wake', 'wake'), false, 'directory hook skipped');
        assert(harness.logs.some(l => l.line.includes('"reason":"not_regular_file"')), 'not_regular_file logged');
        rmRf(onWakePath);

        // (d) Valid executable on-sleep hook runs & receives args + env vars
        writeText(
            onSleepPath,
            `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$1" "$2" "$DISPLAY_SLEEP_EVENT" "$DISPLAY_SLEEP_STATE_FILE" > "${markerFile}"\nexit 0\n`
        );
        chmodExe(onSleepPath);
        assertEq(ext._runUserHook('on-sleep', 'sleep'), true, 'valid on-sleep launched');
        const completed = drainMainContext(2000, () =>
            harness.logs.some(l => l.line.includes('"event":"hook_completed"'))
        );
        assert(completed, 'on-sleep hook_completed logged');
        assertEq(harness.activeTimers.size, 0, 'hook timeout timer cleaned after completion');
        const marker = readText(markerFile).trim();
        assert(marker.startsWith('sleep|') && marker.includes('|sleep|') && marker.endsWith('yuup-display-sleep-state'),
            `marker content valid: ${marker}`);

        // (e) Failing on-wake hook logs exit_code without throwing
        writeText(onWakePath, '#!/bin/sh\nexit 17\n');
        chmodExe(onWakePath);
        assertEq(ext._runUserHook('on-wake', 'wake'), true, 'failing on-wake launched');
        const failedLogged = drainMainContext(2000, () =>
            harness.logs.some(l => l.line.includes('"event":"hook_failed"') && l.line.includes('"exit_code":17'))
        );
        assert(failedLogged, 'hook_failed with exit_code 17 logged');
        assertEq(harness.activeTimers.size, 0, 'timer cleaned after failed hook');

        // (f) Hanging hook with short timeout (250ms) + concurrent duplicate rejection
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '250';
        writeText(onSleepPath, '#!/bin/sh\nexec sleep 30\n');
        chmodExe(onSleepPath);
        assertEq(ext._runUserHook('on-sleep', 'sleep'), true, 'hanging hook launched');
        // Concurrent second launch of same hook must be rejected with already_running
        assertEq(ext._runUserHook('on-sleep', 'sleep'), false, 'duplicate concurrent hook rejected');
        assert(harness.logs.some(l => l.line.includes('"reason":"already_running"')), 'already_running logged');

        const timedOut = drainMainContext(2500, () =>
            harness.logs.some(l => l.line.includes('"event":"hook_timeout"')) &&
            harness.logs.some(l => l.line.includes('"event":"hook_terminated"'))
        );
        assert(timedOut, 'hanging hook killed by timeout and logged');
        assertEq(harness.activeTimers.size, 0, 'zero leaked timers after hook timeout');
        assertEq(ext._activeHooks.size, 0, '_activeHooks map empty after timeout');

        // (g) disable() while hook is running cleans up its GLib.Source timer with zero leaks
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '5000';
        writeText(onWakePath, '#!/bin/sh\nexec sleep 1\n');
        chmodExe(onWakePath);
        assertEq(ext._runUserHook('on-wake', 'wake'), true, 'slow hook launched before disable');
        assertEq(harness.activeTimers.size, 1, '1 hook timeout active before disable');
        const runningProc = ext._activeHooks.get('on-wake').proc;
        ext.disable();
        assertEq(harness.activeTimers.size, 0, 'disable() cleaned active hook timeout timer');
        try {
            runningProc.force_exit();
        } catch {
            // Already exited
        }
        drainMainContext(200);
    });

    // 8. Hook timeout env clamping & strict positive-integer validation
    runTest('getHookTimeoutMs enforces positive whole integer and clamps bounds', () => {
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '0';
        assertEq(extMod.getHookTimeoutMs(), 15000, '0 falls back to default 15000');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '-5';
        assertEq(extMod.getHookTimeoutMs(), 15000, '-5 falls back to default 15000');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '500abc';
        assertEq(extMod.getHookTimeoutMs(), 15000, '500abc falls back to default 15000');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '50';
        assertEq(extMod.getHookTimeoutMs(), 200, 'clamps positive low value to 200');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '9999999';
        assertEq(extMod.getHookTimeoutMs(), 120000, 'clamps high to 120000');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = 'not-a-number';
        assertEq(extMod.getHookTimeoutMs(), 15000, 'falls back to default 15000');
        harness.env.DISPLAY_SLEEP_HOOK_TIMEOUT_MS = '4500';
        assertEq(extMod.getHookTimeoutMs(), 4500, 'accepts valid custom ms');
    });

    // 9. Cycle 2 edge cases: in-flight _triggerSleep wake race, NaN motion coords, transient sysfs failure & recycled event node
    runTest('in-flight _triggerSleep wake race, NaN motion guard, and transient sysfs / hotplug cache safety', () => {
        harness.reset();
        const ext = new DisplaySleepExtension();
        ext.enable();

        // (a) In-flight _triggerSleep Set(3) when a wake happens before callback completes
        harness.autoResolveDbus = false;
        ext._triggerSleep();
        harness.fireAllFakeTimers(); // enters _setPowerSaveMode(3) in flight
        assertEq(harness.pendingDbusCalls.length, 1, 'Set(3) in flight');
        // Simulate wake arriving before Set(3) finishes
        ext._sleeping = false;
        harness.resolvePendingDbusCalls();
        assertEq(harness.activeTimers.size, 0, 'late Set(3) callback did not arm wake timer');
        assertEq(harness.stageHandlers.size, 0, 'late Set(3) callback did not attach stage watch');
        assert(!GLib.file_test(GLib.build_filenamev([runtimeDir, 'yuup-display-sleep-state']), GLib.FileTest.EXISTS),
            'late Set(3) callback did not write sleeping state');
        harness.autoResolveDbus = true;

        // (b) NaN / Infinity coordinates do NOT poison _motionAccumPx
        ext._triggerSleep();
        harness.fireAllFakeTimers();
        harness.fireAllFakeTimers();
        const usbMouse = makeDevice({type: Clutter.InputDeviceType.POINTER_DEVICE, name: 'Logitech G Pro', node: '/dev/input/event1'});
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [NaN, 10]}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [Infinity, -Infinity]}));
        assert(Number.isFinite(ext._motionAccumPx), '_motionAccumPx remains finite after NaN/Inf coords');
        assertEq(ext._sleeping, true, 'NaN/Inf coords did not wake displays');
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [50, 50]}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [75, 50]}));
        assertEq(ext._sleeping, false, 'valid motion still wakes after NaN coords');

        // (c) Transient sysfs error (missing symlink) does NOT poison _deviceCache
        const transientPath = GLib.build_filenamev([sysInputDir, 'event9']);
        const hotplugMouse = makeDevice({type: Clutter.InputDeviceType.POINTER_DEVICE, name: 'Wireless Receiver', node: '/dev/input/event9'});
        assertEq(ext._isPhysicalKeyboardOrMouse(hotplugMouse), false, 'missing sysfs returns false');
        assertEq(ext._deviceCache.has('/dev/input/event9\0Wireless Receiver'), false, 'transient sysfs error NOT cached');
        // Now device symlink appears in sysfs
        Gio.File.new_for_path(transientPath).make_symbolic_link(usbMouseTarget, null);
        assertEq(ext._isPhysicalKeyboardOrMouse(hotplugMouse), true, 'hotplugged device recognized immediately');

        // (d) Recycled node with new name gets distinct cache entry & external sleep clears _deviceCache
        const recycledNameDev = makeDevice({type: Clutter.InputDeviceType.POINTER_DEVICE, name: 'New Wireless Mouse', node: '/dev/input/event9'});
        assertEq(ext._isPhysicalKeyboardOrMouse(recycledNameDev), true, 'recycled node with new name inspected');
        assert(ext._deviceCache.size >= 2, 'cache keyed by node+name');
        harness.emitPropsChanged(3);
        assertEq(ext._deviceCache.size, 0, '_deviceCache cleared on external sleep attach');

        ext.disable();
        rmRf(transientPath);
    });

    // 10. Wave 4: Atomic 0o600 runtime telemetry snapshot + Quick Settings subtitle/accessible-state sync
    runTest('atomic 0600 telemetry snapshot & Quick Settings subtitle/accessible-state sync across transitions', () => {
        harness.reset();
        const ext = new DisplaySleepExtension();
        ext.enable();

        const statusPath = extMod.getTelemetryStatusPath();
        const statusDir = extMod.getTelemetryDirPath();
        assert(statusPath.startsWith(cacheDir), 'telemetry status.json written inside isolated XDG_CACHE_HOME');
        assert(GLib.file_test(statusPath, GLib.FileTest.IS_REGULAR), 'status.json created on enable');

        // Verify exact POSIX permissions: 0600 on status.json and 0700 on parent dir
        const fileMode = Gio.File.new_for_path(statusPath)
            .query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            .get_attribute_uint32('unix::mode') & 0o777;
        const dirMode = Gio.File.new_for_path(statusDir)
            .query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            .get_attribute_uint32('unix::mode') & 0o777;
        assertEq(fileMode, 0o600, 'status.json mode is 0600');
        assertEq(dirMode, 0o700, 'telemetry dir mode is 0700');

        const toggle = ext._indicator._toggle;
        assertEq(toggle.subtitle, 'Deep DPMS Off', 'initial subtitle');
        assertEq(toggle.checked, false, 'initial checked false');
        assert(toggle.accessible_name.includes('Deep DPMS Off'), 'initial accessible_name');

        // 1. Click Sleep Displays -> arming state
        toggle.emitClicked();
        assertEq(toggle.subtitle, 'Sleeping…', 'arming subtitle');
        assertEq(toggle.checked, true, 'arming checked true');
        let snap = JSON.parse(readText(statusPath));
        assertEq(snap.state, 'arming', 'telemetry arming state');

        // 2. Sleep delay fires -> sleeping (pre-arm)
        harness.fireAllFakeTimers();
        assertEq(toggle.subtitle, 'DPMS Off', 'sleeping pre-arm subtitle');
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.state, 'sleeping', 'telemetry sleeping');
        assertEq(snap.transition_count, 1, 'transition_count=1');
        assertEq(snap.sleep_count, 1, 'sleep_count=1');
        assertEq(snap.last_sleep_source, 'manual', 'manual sleep source');

        // 3. Arm delay fires -> DPMS Off • Armed
        harness.fireAllFakeTimers();
        assertEq(toggle.subtitle, 'DPMS Off • Armed', 'armed subtitle');
        assert(toggle.accessible_name.includes('physical wake armed'), 'armed accessible_name');
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.wake_armed, true, 'telemetry wake_armed=true');

        // 4. Spurious wake blocked increments telemetry counter
        harness.dbusPowerSaveMode = 0;
        harness.emitPropsChanged(0);
        harness.fireAllFakeTimers();
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.spurious_wakes_blocked, 1, 'spurious_wakes_blocked=1');

        // 5. Physical keyboard wake updates subtitle + telemetry last_wake
        const usbKbd = makeDevice({type: Clutter.InputDeviceType.KEYBOARD_DEVICE, name: 'Keychron K2', node: '/dev/input/event0'});
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.KEY_PRESS, device: usbKbd}));
        assertEq(toggle.subtitle, 'Last wake: Keyboard', 'post-wake subtitle Keyboard');
        assertEq(toggle.checked, false, 'post-wake checked false');
        assert(toggle.accessible_name.includes('Keyboard'), 'post-wake accessible_name');
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.state, 'awake', 'telemetry awake');
        assertEq(snap.transition_count, 2, 'transition_count=2');
        assertEq(snap.wake_count, 1, 'wake_count=1');
        assertEq(snap.last_wake.source, 'physical_key', 'last_wake.source=physical_key');
        assertEq(snap.last_wake.device_class, 'keyboard', 'last_wake.device_class=keyboard');
        assert(typeof snap.last_wake.at === 'string' && snap.last_wake.at.length > 0, 'last_wake.at set');

        // 6. Second sleep + mouse motion wake + disable-while-sleeping preserves sleeping telemetry
        toggle.emitClicked();
        harness.fireAllFakeTimers();
        harness.fireAllFakeTimers();
        const usbMouse = makeDevice({type: Clutter.InputDeviceType.POINTER_DEVICE, name: 'Logitech G Pro', node: '/dev/input/event1'});
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [0, 0]}));
        harness.emitStageEvent(makeEvent({type: Clutter.EventType.MOTION, device: usbMouse, coords: [30, 0]}));
        assertEq(toggle.subtitle, 'Last wake: Mouse', 'post-wake subtitle Mouse');
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.transition_count, 4, 'transition_count=4');
        assertEq(snap.last_wake.source, 'physical_motion', 'last_wake.source=physical_motion');
        assertEq(snap.last_wake.device_class, 'pointer', 'last_wake.device_class=pointer');

        // Enter sleep and disable() -> telemetry MUST remain 'sleeping' (never falsified to 'awake')
        toggle.emitClicked();
        harness.fireAllFakeTimers();
        ext.disable();
        snap = JSON.parse(readText(statusPath));
        assertEq(snap.state, 'sleeping', 'disable() while sleeping preserves sleeping telemetry');
    });

    // 11. Wave 4: Hook exit status & duration_ms recorded in status.json + symlink/unwritable cache throw-safety
    runTest('telemetry records on-sleep/on-wake hook outcomes and stays throw-safe on symlinks/bad cache paths', () => {
        harness.reset();
        harness.realTimeouts = true;
        const ext = new DisplaySleepExtension();
        ext.enable();

        const hookDir = GLib.build_filenamev([configDir, 'display-sleep']);
        const onSleepPath = GLib.build_filenamev([hookDir, 'on-sleep']);
        const onWakePath = GLib.build_filenamev([hookDir, 'on-wake']);
        writeText(onSleepPath, '#!/bin/sh\nexit 0\n');
        chmodExe(onSleepPath);
        writeText(onWakePath, '#!/bin/sh\nexit 9\n');
        chmodExe(onWakePath);

        assertEq(ext._runUserHook('on-sleep', 'sleep'), true, 'on-sleep hook started');
        assertEq(ext._runUserHook('on-wake', 'wake'), true, 'on-wake hook started');
        const done = drainMainContext(2500, () => {
            const snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
            return snap.hooks['on-sleep']?.status === 'completed' &&
                snap.hooks['on-wake']?.status === 'failed';
        });
        assert(done, 'both hook results persisted to status.json');

        const snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.hooks['on-sleep'].ok, true, 'on-sleep ok=true');
        assertEq(snap.hooks['on-sleep'].exit_code, 0, 'on-sleep exit_code=0');
        assert(Number.isFinite(snap.hooks['on-sleep'].duration_ms), 'on-sleep duration_ms numeric');
        assertEq(snap.hooks['on-wake'].ok, false, 'on-wake ok=false');
        assertEq(snap.hooks['on-wake'].exit_code, 9, 'on-wake exit_code=9');
        assert(Number.isFinite(snap.hooks['on-wake'].duration_ms), 'on-wake duration_ms numeric');

        // Symlinked status.json target rejected safely without throwing or following symlink
        const outsideTarget = GLib.build_filenamev([tmpDir, 'outside.txt']);
        writeText(outsideTarget, 'UNTOUCHED\n');
        const statusPath = extMod.getTelemetryStatusPath();
        Gio.File.new_for_path(statusPath).delete(null);
        Gio.File.new_for_path(statusPath).make_symbolic_link(outsideTarget, null);
        assertEq(extMod.writeTelemetrySnapshot({state: 'awake'}), false, 'symlink target rejected');
        assertEq(readText(outsideTarget), 'UNTOUCHED\n', 'symlink target not overwritten');

        // Unwritable/non-directory XDG_CACHE_HOME fails gracefully without throwing
        const fileAsCache = GLib.build_filenamev([tmpDir, 'not-a-dir']);
        writeText(fileAsCache, 'blocker\n');
        harness.env.XDG_CACHE_HOME = fileAsCache;
        assertEq(extMod.writeTelemetrySnapshot({state: 'awake'}), false, 'file-as-cache returns false without throwing');

        // Indicator C-side 'destroy' signal cleans up clicked handler cleanly
        ext._indicator.emit('destroy');
        assertEq(harness.toggleHandlers.size, 0, 'C-side destroy cleaned toggle clicked signal');
        ext.disable();
    });

    // 12. Wave 4 Cycle 2 regression tests: async lock/unlock telemetry preservation, 0644->0600 tightening,
    //     re-entrant _triggerSleep guard, relative XDG_CACHE_HOME rejection, disable-while-arming, invalid snapshot
    runTest('Cycle 2 hardening: async lock/unlock preservation, 0644->0600 tightening, re-entrant sleep, relative XDG, arming disable & invalid payload', () => {
        harness.reset();

        // (a) Invalid snapshot payloads rejected cleanly without writing "undefined\n"
        assertEq(extMod.writeTelemetrySnapshot(undefined), false, 'undefined snapshot rejected');
        assertEq(extMod.writeTelemetrySnapshot(null), false, 'null snapshot rejected');
        assertEq(extMod.writeTelemetrySnapshot([1, 2, 3]), false, 'array snapshot rejected');
        assert(!GLib.file_test(extMod.getTelemetryStatusPath(), GLib.FileTest.EXISTS),
            'no status.json written on invalid snapshot');

        // (b) Pre-existing 0644 status.json tightened to 0600 on overwrite
        const statusPath = extMod.getTelemetryStatusPath();
        writeText(statusPath, '{"stale":true}\n');
        Gio.File.new_for_path(statusPath).set_attribute_uint32(
            'unix::mode', 0o644, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null
        );
        const modeBefore = Gio.File.new_for_path(statusPath)
            .query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            .get_attribute_uint32('unix::mode') & 0o777;
        assertEq(modeBefore, 0o644, 'pre-existing status.json starts 0644');
        assertEq(extMod.writeTelemetrySnapshot({schema_version: 1, state: 'awake'}), true, 'overwrite succeeded');
        const modeAfter = Gio.File.new_for_path(statusPath)
            .query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            .get_attribute_uint32('unix::mode') & 0o777;
        assertEq(modeAfter, 0o600, 'pre-existing 0644 status.json tightened to 0600');

        // (c) Relative XDG_CACHE_HOME ignored per XDG Base Directory Spec
        harness.env.XDG_CACHE_HOME = 'relative/cache/path';
        const resolvedDir = extMod.getTelemetryDirPath();
        assert(GLib.path_is_absolute(resolvedDir), 'relative XDG_CACHE_HOME ignored in favor of absolute path');
        assert(!resolvedDir.includes('relative/cache/path'), 'relative path not used');
        harness.env.XDG_CACHE_HOME = cacheDir;

        // (d) Re-entrant _triggerSleep() while arming or sleeping is a no-op (does not disarm wake watch or double-count)
        harness.reset();
        const ext = new DisplaySleepExtension();
        ext.enable();
        const toggle = ext._indicator._toggle;

        toggle.emitClicked(); // arming
        assertEq(ext._armingSleep, true, 'arming');
        const timerId1 = ext._timeoutId;
        toggle.emitClicked(); // re-entrant click while arming
        assertEq(ext._timeoutId, timerId1, 're-entrant click while arming did not reschedule timer');

        harness.fireAllFakeTimers(); // enters sleep (sleep_count=1)
        harness.fireAllFakeTimers(); // wake watch armed
        assertEq(ext._sleeping, true, 'sleeping');
        assertEq(ext._wakeArmed, true, 'wake armed');
        assertEq(harness.stageHandlers.size, 1, '1 stage handler');

        harness.menuOpen = true;
        toggle.emitClicked(); // re-entrant click while sleeping
        assertEq(harness.menuClosedCount, 1, 'menu still closes');
        assertEq(ext._armingSleep, false, 'did not set _armingSleep while already sleeping');
        assertEq(ext._wakeArmed, true, 'stage wake watch stayed armed');
        assertEq(harness.stageHandlers.size, 1, 'stage handler untouched');
        let snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.sleep_count, 1, 'sleep_count not double-incremented');
        assertEq(snap.transition_count, 1, 'transition_count not double-incremented');

        // (e) Async lock/unlock disable() -> enable() while PowerSaveMode=3 preserves sleeping state & counters!
        ext.disable();
        snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.state, 'sleeping', 'disable() kept sleeping on disk');
        assertEq(snap.sleep_count, 1, 'sleep_count=1 before re-enable');

        harness.autoResolveDbus = false;
        harness.dbusPowerSaveMode = 3;
        ext.enable();
        // BEFORE async Get resolves: status.json MUST NOT have been clobbered to 'awake' or zeroed!
        snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.state, 'sleeping', 'async enable() did not clobber sleeping status.json before Get resolved');
        assertEq(snap.sleep_count, 1, 'async enable() preserved sleep_count=1 before Get resolved');
        assertEq(snap.last_sleep_source, 'manual', 'preserved last_sleep_source=manual');

        // Now resolve async Get(PowerSaveMode=3): attaches without double-counting sleep_count!
        harness.resolvePendingDbusCalls();
        assertEq(ext._sleeping, true, 'attached to PowerSaveMode=3');
        assertEq(ext._wakeArmed, true, 'wake armed on attach');
        snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.state, 'sleeping', 'still sleeping after async attach');
        assertEq(snap.sleep_count, 1, 'did not double-count sleep_count on attach');
        assertEq(snap.transition_count, 1, 'did not double-count transition_count on attach');
        assertEq(snap.last_sleep_source, 'manual', 'preserved original manual sleep source');
        harness.autoResolveDbus = true;
        ext.disable();

        // (f) disable() during transient _armingSleep delay persists 'awake' (not stuck at 'arming')
        harness.reset();
        ext.enable();
        ext._indicator._toggle.emitClicked();
        snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.state, 'arming', 'arming persisted while delay active');
        ext.disable();
        snap = JSON.parse(readText(extMod.getTelemetryStatusPath()));
        assertEq(snap.state, 'awake', 'disable() while arming cleared transient arming state to awake');
    });

    extMod.setLogSink(null);
} finally {
    rmRf(tmpDir);
}

print(`\nDisplay Sleep test results: ${passed} passed, ${failed} failed.`);
if (failed > 0)
    system.exit(1);
