//! Parte nativa do Lume: cofre de credenciais do sistema, navegador padrão e gravação de arquivos.

use keyring::{Entry, Error};
use tauri::{AppHandle, Url};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const SERVICE: &str = "app.lume.desktop";
const ACCOUNT: &str = "session";

fn entry() -> Result<Entry, String> {
    Entry::new(SERVICE, ACCOUNT).map_err(|error| error.to_string())
}

// O cofre pode pedir desbloqueio ao usuário, então as chamadas saem da thread da janela.
async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn session_load() -> Result<Option<String>, String> {
    blocking(|| match entry()?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    })
    .await
}

#[tauri::command]
async fn session_save(value: String) -> Result<(), String> {
    blocking(move || {
        entry()?
            .set_password(&value)
            .map_err(|error| error.to_string())
    })
    .await
}

#[tauri::command]
async fn session_clear() -> Result<(), String> {
    blocking(|| match entry()?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    })
    .await
}

/// Só HTTPS: um link em uma resposta não pode abrir arquivos nem outros programas.
#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let url = Url::parse(&url).map_err(|error| error.to_string())?;
    if url.scheme() != "https" {
        return Err("só links HTTPS".into());
    }
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|error| error.to_string())
}

/// Grava onde a pessoa escolher na janela do sistema. Devolve falso se ela cancelar.
#[tauri::command]
async fn save_text(app: AppHandle, name: String, text: String) -> Result<bool, String> {
    blocking(move || {
        let Some(path) = app.dialog().file().set_file_name(name).blocking_save_file() else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        std::fs::write(path, text).map_err(|error| error.to_string())?;
        Ok(true)
    })
    .await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            session_load,
            session_save,
            session_clear,
            open_external,
            save_text
        ])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Lume");
}
