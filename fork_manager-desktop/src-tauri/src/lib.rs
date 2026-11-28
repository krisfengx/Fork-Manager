mod commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::cmd_status,
            commands::cmd_session,
            commands::cmd_token_login,
            commands::cmd_logout,
            commands::cmd_list_repos,
            commands::cmd_repo_meta,
            commands::cmd_overview,
            commands::cmd_install_workflow,
            commands::cmd_set_secret,
            commands::cmd_run_sync,
            commands::cmd_list_runs,
            commands::cmd_delete_runs,
            commands::cmd_list_secrets,
            commands::cmd_releases,
            commands::cmd_releases_list,
            commands::cmd_releases_delete,
            commands::cmd_releases_mirror,
            commands::cmd_releases_snapshot,
            commands::cmd_oauth_start,
            commands::cmd_oauth_status,
            commands::cmd_open_url,
            commands::cmd_config_begin,
            commands::cmd_config_cancel
        ])
        .run(tauri::generate_context!())
        .expect("error while running Fork Manager");
}
