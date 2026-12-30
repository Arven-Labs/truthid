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
#[serde(default)]
pub(crate) struct BundlerConfig {
    pub api_key: String,
    pub network: String,
}

/// Lê a config do bundler. Arquivo ausente ou vazio = config padrão (nunca
/// configurado); arquivo ilegível ou corrompido = `Err`, pra a UI não mostrar
/// o Pimlico como pendente a quem já configurou. `save_config` sobrescreve o
/// arquivo, então salvar de novo conserta um arquivo de conteúdo inválido (por
/// isso só esse erro leva a saída guiada; em erro de I/O não se manda
/// sobrescrever).
pub(crate) fn load_config() -> Result<BundlerConfig, String> {
    let path = crate::config::truthid_file_path("bundler_config.json")?;
    load_config_from(&path)
}

pub(crate) fn load_config_from(path: &Path) -> Result<BundlerConfig, String> {
    crate::config::load_json(path).map_err(|e| {
        // A saída guiada só vale quando o problema é o CONTEÚDO (JSON inválido,
        // UTF-16 ou UTF-8 inválido = `ErrorKind::InvalidData`, que o `Display`
        // escreve "invalid data"): salvar de novo reescreve o arquivo. Em erro
        // de I/O (permissão, diretório, disco) sobrescrever não conserta e pode
        // apagar uma chave que está íntegra.
        if e.contains("is not valid JSON") || e.contains("invalid data") {
            format!("{e}; save the Pimlico key again in Settings → Transactions (Pimlico) to rewrite the file")
        } else {
            e
        }
    })
}

pub(crate) fn save_config(config: &BundlerConfig) -> Result<(), String> {
    let path = crate::config::truthid_file_path("bundler_config.json")?;
    save_config_to(&path, config)
}

/// A `api_key` é segredo: o arquivo sai 0600 em Unix (P115.2). No Windows o
/// `secret` não faz nada (sem ACL; ver P115.3).
pub(crate) fn save_config_to(path: &Path, config: &BundlerConfig) -> Result<(), String> {
    crate::config::save_json(path, config, true)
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
        // Erro de I/O: salvar de novo não conserta, então sem a saída guiada.
        assert!(
            !result.unwrap_err().contains("Pimlico"),
            "erro de I/O não deve mandar sobrescrever o arquivo"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn load_bytes(label: &str, bytes: &[u8]) -> Result<BundlerConfig, String> {
        let dir = fresh_dir(label);
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, bytes).unwrap();
        let result = load_config_from(&path);
        let _ = std::fs::remove_dir_all(&dir);
        result
    }

    // P114.1: editores do Windows gravam UTF-8 com BOM.
    #[test]
    fn load_config_from_utf8_bom_reads_the_fields() {
        let config = load_bytes(
            "bom",
            "\u{feff}{\"api_key\":\"pk_x\",\"network\":\"base\"}".as_bytes(),
        )
        .unwrap();
        assert_eq!(config.api_key, "pk_x");
        assert_eq!(config.network, "base");
    }

    // P114.2: `{}` e arquivo sem `network` não são "corrompidos".
    #[test]
    fn load_config_from_empty_object_is_default() {
        let config = load_bytes("empty_object", b"{}").unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "");
    }

    #[test]
    fn load_config_from_file_without_network_keeps_the_key() {
        let config = load_bytes("no_network", br#"{"api_key":"pk_x"}"#).unwrap();
        assert_eq!(config.api_key, "pk_x");
        assert_eq!(config.network, "");
    }

    // P114: arquivo só com BOM, depois de remover o BOM, é vazio (config padrão).
    #[test]
    fn load_config_from_bom_only_is_default() {
        let config = load_bytes("bom_only", "\u{feff}".as_bytes()).unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "");
    }

    // P114: sem `api_key` o arquivo não é lido como corrompido; o campo fica vazio.
    #[test]
    fn load_config_from_network_only_keeps_the_network_and_empty_key() {
        let config = load_bytes("network_only", br#"{"network":"base"}"#).unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "base");
    }

    // P114.1/P114.4: UTF-16 (PowerShell 5, Notepad antigo) continua `Err`,
    // sem eco do conteúdo, e agora diz o que fazer.
    #[test]
    fn load_config_from_utf16_is_err_that_says_how_to_fix_it_without_the_key() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in r#"{"api_key":"SEGREDO-123","network":"base"}"#.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let message = load_bytes("utf16", &bytes).unwrap_err();
        assert!(
            !message.contains("SEGREDO-123"),
            "a mensagem vazou a api_key: {message}"
        );
        assert!(
            message.contains("Pimlico"),
            "a mensagem deve dizer onde salvar de novo: {message}"
        );
    }

    #[test]
    fn load_config_from_corrupt_json_error_says_how_to_fix_it() {
        let message = load_bytes("corrupt_hint", br#"{"api_key":"#).unwrap_err();
        assert!(
            message.contains("Pimlico"),
            "a mensagem deve dizer onde salvar de novo: {message}"
        );
    }

    // P114.5: bordas que já tinham comportamento, agora fixadas.
    #[test]
    fn load_config_from_whitespace_only_is_default() {
        let config = load_bytes("spaces", b"  \n\t ").unwrap();
        assert_eq!(config.api_key, "");
        assert_eq!(config.network, "");
    }

    #[test]
    fn load_config_from_invalid_utf8_is_err() {
        assert!(load_bytes("bad_utf8", &[b'{', 0xC3, 0x28, b'}']).is_err());
    }

    #[test]
    fn load_config_from_null_is_err() {
        assert!(load_bytes("null", b"null").is_err());
    }

    // P114: `PermissionDenied` é erro de I/O, não de conteúdo: não leva a saída
    // guiada ("salve de novo") nem o segredo. Roda como não-root no CI.
    #[test]
    #[cfg(unix)]
    fn load_config_from_permission_denied_is_err_without_save_hint() {
        use std::os::unix::fs::PermissionsExt;
        let dir = fresh_dir("permission_denied");
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, r#"{"api_key":"SEGREDO-123","network":"base"}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(
            std::fs::read(&path).is_err(),
            "teste exige usuário não-root: chmod 000 ainda legível"
        );

        let result = load_config_from(&path);
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        let message = result.expect_err("arquivo sem permissão de leitura deve ser Err");

        assert!(
            !message.contains("SEGREDO-123"),
            "a mensagem vazou a api_key: {message}"
        );
        assert!(
            message.contains("permission denied"),
            "esperava a categoria do erro de I/O: {message}"
        );
        assert!(
            !message.contains("Pimlico"),
            "erro de I/O não deve mandar sobrescrever o arquivo: {message}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // P115.2: a `api_key` não pode ficar legível por grupo ou mundo.
    #[test]
    #[cfg(unix)]
    fn save_config_to_creates_the_file_with_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = fresh_dir("save_new");
        let path = dir.join("bundler_config.json");
        let config = BundlerConfig {
            api_key: "pk_x".into(),
            network: "base".into(),
        };

        save_config_to(&path, &config).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(load_config_from(&path).unwrap().api_key, "pk_x");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn save_config_to_narrows_an_existing_world_readable_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = fresh_dir("save_narrow");
        let path = dir.join("bundler_config.json");
        std::fs::write(&path, r#"{"api_key":"antiga","network":"base"}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let config = BundlerConfig {
            api_key: "nova".into(),
            network: "base".into(),
        };

        save_config_to(&path, &config).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(load_config_from(&path).unwrap().api_key, "nova");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
