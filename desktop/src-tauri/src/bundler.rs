use serde::{Deserialize, Serialize};
use std::path::Path;

/// Config do bundler Pimlico usado pra montar/enviar UserOperations ERC-4337
/// pela device key (sem Ledger) — mirror de `BundlerConfigService` no Mobile
/// (`mobile/lib/services/bundler_config_service.dart`), mesmo padrão de
/// persistência local em JSON usado pela wallet Arweave
/// (`crate::get_arweave_wallet`/`set_arweave_wallet`). Sem UI de configuração
/// ainda — só o suficiente pra configurar a chave manualmente uma vez e os
/// testes conseguirem rodar contra o bundler de verdade.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub(crate) struct BundlerConfig {
    pub api_key: String,
    pub network: String,
}

/// Lê a config do bundler. Arquivo ausente ou vazio = config padrão (nunca
/// configurado); arquivo ilegível ou corrompido = `Err`, pra a UI não mostrar
/// o Pimlico como pendente a quem já configurou. `save_config` sobrescreve o
/// arquivo, então salvar de novo é o jeito de consertar um arquivo corrompido.
pub(crate) fn load_config() -> Result<BundlerConfig, String> {
    let path = crate::config::truthid_file_path("bundler_config.json")?;
    load_config_from(&path)
}

pub(crate) fn load_config_from(path: &Path) -> Result<BundlerConfig, String> {
    crate::config::load_json(path)
}

pub(crate) fn save_config(config: &BundlerConfig) -> Result<(), String> {
    let path = crate::config::truthid_file_path("bundler_config.json")?;
    crate::config::save_json(&path, config)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Diretório novo e vazio, com nome próprio por teste e por execução
    /// (pid + relógio, como em `DeviceKeyFixture` de `lib.rs`): os testes
    /// rodam em paralelo e execuções simultâneas não podem dividir o caminho.
    fn fresh_dir(label: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "truthid_bundler_{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Grava `content` como config, exige `Err` e que a mensagem não traga o
    /// segredo marcado.
    fn assert_err_without_secret(label: &str, content: &str) {
        let dir = fresh_dir(label);
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, content).unwrap();
        let result = load_config_from(&path);
        assert!(result.is_err(), "{label}: deve ser Err, veio {result:?}");
        let message = result.unwrap_err();
        assert!(
            !message.contains("SEGREDO-123"),
            "{label}: a mensagem de erro vazou a api_key: {message}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_missing_file_is_default() {
        let dir = fresh_dir("missing");
        let config = load_config_from(&dir.join("bundler_config.json")).unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_valid_json_reads_both_fields() {
        let dir = fresh_dir("valid");
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, r#"{"api_key":"pk_x","network":"base"}"#).unwrap();
        let config = load_config_from(&path).unwrap();
        assert_eq!(config.api_key, "pk_x");
        assert_eq!(config.network, "base");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_empty_file_is_default() {
        let dir = fresh_dir("empty");
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, "").unwrap();
        let config = load_config_from(&path).unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_corrupt_json_is_err_and_does_not_leak_the_key() {
        assert_err_without_secret("truncated", r#"{"api_key":"SEGREDO-123","network":"#);
    }

    // O erro de EOF do serde_json não traz conteúdo no `Display`; só os erros
    // de TIPO ecoam o valor lido (`invalid type: string "SEGREDO-123", ...`),
    // como no caso da string no topo. No caso do array, o `Display` diz só
    // `sequence`; ele entra como variante, não como o discriminante.
    #[test]
    fn load_config_from_wrong_top_level_type_does_not_leak_the_key() {
        assert_err_without_secret("top_level_string", r#""SEGREDO-123""#);
    }

    #[test]
    fn load_config_from_wrong_field_type_does_not_leak_the_key() {
        assert_err_without_secret(
            "field_array",
            r#"{"api_key":["SEGREDO-123"],"network":"x"}"#,
        );
    }

    #[test]
    fn load_config_from_directory_is_err() {
        let dir = fresh_dir("directory");
        let result = load_config_from(&dir);
        assert!(
            result.is_err(),
            "caminho que é diretório deve ser Err, veio {result:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
