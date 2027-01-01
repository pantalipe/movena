#![cfg_attr(
    all(target_os = "windows", any(not(debug_assertions), feature = "panda-gui")),
    windows_subsystem = "windows"
)]

fn main() {
    movena_lib::run();
}
