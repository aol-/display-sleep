# Display Sleep (`display-sleep@yuup.com`)

GNOME Shell 50 / 51+ Quick Settings extension that adds a **Sleep Displays** button to put all monitors into DPMS standby via `org.gnome.Mutter.DisplayConfig.PowerSaveMode`, with compositor-level wake-on-input via `Meta.IdleMonitor.add_user_active_watch`.

## Why?

Setting `org.gnome.Mutter.DisplayConfig.PowerSaveMode = 1` directly bypasses `gsd-power`, so Mutter latches the displays asleep without automatically clearing `PowerSaveMode` back to `0` on keypress or mouse movement.

**Display Sleep v1.1.0** solves this cleanly:
- Waits `650ms` after clicking **Sleep Displays** so pointer release and Quick Settings menu close do not immediately wake the monitors.
- Arms a one-shot `global.backend.get_core_idle_monitor().add_user_active_watch(...)` after `350ms` so **any keypress or mouse movement** immediately resets `PowerSaveMode = 0` (with a `300ms` follow-up verification).
- Subscribes to `PropertiesChanged` on `org.gnome.Mutter.DisplayConfig` to clean up watches if displays wake externally.
- Pairs with [gnome-wayland-idle-watcher](https://github.com/aol-/gnome-wayland-idle-watcher) (`v1.2.0+`) as an external `PowerSaveMode` wake failsafe.

## Installation

### Option 1: Install from `.shell-extension.zip` (Recommended)
Download `display-sleep@yuup.com.shell-extension.zip` from [labs.yuup.com](https://yuup.com/labs) or [GitHub Releases](https://github.com/aol-/display-sleep/releases/latest) and run:

```bash
gnome-extensions install --force display-sleep@yuup.com.shell-extension.zip
```

Log out and log back in on Wayland so GNOME Shell loads the updated extension, then enable it:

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
