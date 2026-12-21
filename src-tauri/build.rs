use std::path::Path;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=../native/WocowDiskHelper.cs");
    println!("cargo:rerun-if-changed=../resources/icon.ico");
    println!("cargo:rerun-if-changed=../resources/icon.png");

    // Ensure WocowDiskHelper.exe exists and is up to date before include_bytes!
    let helper_cs = Path::new("../native/WocowDiskHelper.cs");
    let helper_exe = Path::new("../resources/WocowDiskHelper.exe");
    let icon_ico = Path::new("../resources/icon.ico");

    let needs_build = if !helper_exe.exists() {
        true
    } else {
        match (helper_cs.metadata().and_then(|m| m.modified()), helper_exe.metadata().and_then(|m| m.modified())) {
            (Ok(cs_time), Ok(exe_time)) => cs_time > exe_time,
            _ => false,
        }
    };

    if needs_build {
        let csc = r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe";
        if Path::new(csc).exists() {
            let status = Command::new(csc)
                .args([
                    "/nologo",
                    "/target:winexe",
                    "/optimize+",
                    "/platform:x64",
                    &format!("/win32icon:{}", icon_ico.display()),
                    "/r:System.dll",
                    "/r:System.Core.dll",
                    "/r:System.Management.dll",
                    "/r:System.Web.Extensions.dll",
                    &format!("/out:{}", helper_exe.display()),
                    &helper_cs.display().to_string(),
                ])
                .status()
                .expect("Failed to invoke csc.exe to build WocowDiskHelper.exe");
            assert!(status.success(), "csc.exe failed to build WocowDiskHelper.exe");
        }
    }

    tauri_build::build()
}
