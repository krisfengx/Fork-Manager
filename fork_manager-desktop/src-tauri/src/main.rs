#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn main() {
    // 强制把 WebView2 用户数据目录固定在 E 盘项目内，
    // 避免 Tauri 默认写入 C 盘用户目录（AppData\Local\<identifier>\EBWebView）。
    #[cfg(windows)]
    {
        use std::env;
        use std::fs;
        use std::path::PathBuf;

        // exe 位于 <项目根>/src-tauri/target/debug/，向上三级即项目根。
        let exe_dir = env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        let project_root = exe_dir
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| exe_dir.clone());
        let data_dir = project_root.join(".workbuddy").join("webview-data");

        if fs::create_dir_all(&data_dir).is_ok() {
            // 仅当外部环境未显式指定时才设置，尊重上层覆盖。
            if env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
                env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data_dir);
            }
        }
    }

    fork_manager_lib::run()
}
