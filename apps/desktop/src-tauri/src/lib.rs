//! Parte nativa do Lume: guarda a sessão no cofre de credenciais do sistema operacional.

use keyring::{Entry, Error};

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            session_load,
            session_save,
            session_clear
        ])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Lume");
}
