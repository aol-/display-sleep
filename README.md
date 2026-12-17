# Display Sleep (`display-sleep@yuup.com`)

GNOME Shell 50 / 51+ Quick Settings extension that adds a **Sleep Displays** button to put all monitors into deep hardware DPMS sleep (`org.gnome.Mutter.DisplayConfig.PowerSaveMode = 3` / `Off`), lock them asleep against spurious non-physical wakes, and wake them **only** on genuine physical mouse or physical keyboard input.

## Why?

1. Setting `org.gnome.Mutter.DisplayConfig.PowerSaveMode` directly bypasses `gsd-power`, so Mutter does not clear `PowerSaveMode` back to `0` on user input unless an explicit wake watch is armed.
2. Relying on `Meta.IdleMonitor.add_user_active_watch` causes false wakes after 30–120 minutes because Mutter's `event_callback` resets `Meta.IdleMonitor` on *any* non-`ENTER`/`LEAVE` Clutter event — including wireless mouse power-save disconnects (`DEVICE_REMOVED`), DisplayPort/HDMI ALSA jack switches, virtual devices (`ydotoold`, XTEST, RemoteDesktop), `UPower` property updates, and 1px optical sensor micro-jitter.

**Display Sleep v1.3.2** solves both problems cleanly:
- Uses `PowerSaveMode = 3` (`Off` — deep hardware DPMS sleep) instead of shallow standby (`1`).
- Declares `"session-modes": ["user", "unlock-dialog"]` and never wakes displays or spoofs a physical wake stamp in `disable()`, so GNOME's 5-minute `ScreenShield` activation never disables the extension or wakes sleeping monitors onto a black curtain.
- Inspects `Clutter.Stage` `captured-event` source devices against `/sys/class/input/event*` (`bustype`, `phys`, non-virtual sysfs path) so **only real physical keyboard key presses (including IBus-dispatched Wayland key events) or intentional physical mouse clicks/scrolls/movement (`>= 16px`, using Mutter 50/51-safe `get_coords()`)** wake the displays (dismissing `ScreenShield` cleanly on physical wake).
- Properly recursively unpacks `GLib.Variant` `PowerSaveMode` values from D-Bus `PropertiesChanged` and `Properties.Get`, attaches to active DPMS sleep on `enable()`, blocks spurious external `PowerSaveMode = 0` resets while sleeping, and coordinates seamlessly with [gnome-wayland-idle-watcher](https://github.com/aol-/gnome-wayland-idle-watcher) (`v1.3.2+`) via tagged `$XDG_RUNTIME_DIR/yuup-display-physical-wake` stamps as a kernel `evdev` physical-only deep-sleep guardian and wake failsafe.
- Exposes sleep state at `$XDG_RUNTIME_DIR/yuup-display-sleep-state` (`sleeping <ISO-8601>` / `awake <ISO-8601>`) and asynchronously executes optional XDG user hooks (`$XDG_CONFIG_HOME/display-sleep/on-sleep` and `$XDG_CONFIG_HOME/display-sleep/on-wake`, passed `<sleep|wake> <ISO-8601>`) when displays enter manual deep sleep or wake on physical input — ideal for arming overnight jobs or automations when clicking **Sleep Displays**.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
```bash
gnome-extensions install --force dist/display-sleep@yuup.com.shell-extension.zip
```

Log out and log back in on Wayland so GNOME Shell loads the updated ESM module, then ensure it is enabled:

```bash
gnome-extensions enable display-sleep@yuup.com
```

### Option 2: Install from Source
```bash
mkdir -p ~/.local/share/gnome-shell/extensions/display-sleep@yuup.com
cp extension.js metadata.json LICENSE README.md ~/.local/share/gnome-shell/extensions/display-sleep@yuup.com/
```

## License

GPL-3.0-or-later — [labs.yuup.com](https://yuup.com/labs)
