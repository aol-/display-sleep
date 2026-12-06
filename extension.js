/*
 * Display Sleep for GNOME Shell 50/51+
 * Adds a "Sleep Displays" quick button to the Quick Settings menu that puts all
 * monitors into DPMS sleep mode via Mutter's DisplayConfig PowerSaveMode D-Bus property,
 * and arms a Meta.IdleMonitor user-active watch so any keypress or mouse input wakes
 * displays immediately.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

const SLEEP_DELAY_MS = 650;
const WAKE_ARM_DELAY_MS = 350;
const WAKE_VERIFY_DELAY_MS = 300;

const DISPLAY_CONFIG_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const DBUS_PROPS_IFACE = 'org.freedesktop.DBus.Properties';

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
        this._activeWatchId = 0;
        this._propsSignalId = 0;
        this._sleeping = false;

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
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._clearTimers();
        this._removeActiveWatch();

        if (this._propsSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._propsSignalId);
            this._propsSignalId = 0;
        }

        if (this._sleeping) {
            this._sleeping = false;
            this._setPowerSaveMode(0);
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    _clearTimers() {
        for (const key of ['_timeoutId', '_armWakeTimeoutId', '_wakeVerifyTimeoutId']) {
            if (this[key]) {
                GLib.Source.remove(this[key]);
                this[key] = 0;
            }
        }
    }

    _getIdleMonitor() {
        return global.backend?.get_core_idle_monitor?.() ?? null;
    }

    _removeActiveWatch() {
        if (this._activeWatchId) {
            const monitor = this._getIdleMonitor();
            if (monitor) {
                try {
                    monitor.remove_watch(this._activeWatchId);
                } catch (e) {
                    console.error('[display-sleep] Failed to remove idle watch:', e);
                }
            }
            this._activeWatchId = 0;
        }
    }

    _onDisplayPropsChanged(params) {
        try {
            const [, changed] = params.deep_unpack();
            if (!changed || !Object.prototype.hasOwnProperty.call(changed, 'PowerSaveMode'))
                return;
            const mode = changed.PowerSaveMode;
            if (mode === 0) {
                this._sleeping = false;
                if (this._armWakeTimeoutId) {
                    GLib.Source.remove(this._armWakeTimeoutId);
                    this._armWakeTimeoutId = 0;
                }
                this._removeActiveWatch();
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
        this._removeActiveWatch();

        // Wait briefly so pointer release and menu close do not immediately wake the displays.
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SLEEP_DELAY_MS, () => {
            this._timeoutId = 0;
            this._setPowerSaveMode(1, ok => {
                if (ok)
                    this._armWakeWatch();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _armWakeWatch() {
        this._sleeping = true;
        if (this._armWakeTimeoutId) {
            GLib.Source.remove(this._armWakeTimeoutId);
            this._armWakeTimeoutId = 0;
        }

        // Brief settle window so DPMS off transition jitter does not trigger immediate wake.
        this._armWakeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_ARM_DELAY_MS, () => {
            this._armWakeTimeoutId = 0;
            if (!this._sleeping)
                return GLib.SOURCE_REMOVE;

            this._removeActiveWatch();
            const monitor = this._getIdleMonitor();
            if (!monitor) {
                console.error('[display-sleep] Core Meta.IdleMonitor unavailable; cannot arm wake watch');
                return GLib.SOURCE_REMOVE;
            }

            this._activeWatchId = monitor.add_user_active_watch(() => {
                this._activeWatchId = 0;
                this._wakeDisplays();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _wakeDisplays() {
        this._clearTimers();
        this._removeActiveWatch();
        this._sleeping = false;

        this._setPowerSaveMode(0, ok => {
            if (!ok)
                return;
            this._wakeVerifyTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_VERIFY_DELAY_MS, () => {
                this._wakeVerifyTimeoutId = 0;
                this._verifyAwake();
                return GLib.SOURCE_REMOVE;
            });
        });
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
                    const [variant] = conn.call_finish(res).deep_unpack();
                    if (variant !== 0 && !this._sleeping)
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
