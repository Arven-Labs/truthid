// Lock único das duas wallets (a local e a Arweave), P117. Mesmo padrão de
// `lock_device_key` (`lib.rs`, P109) e `vault::lock_vault`.
//
// `config::get_keyring_or_file` MIGRA o arquivo de fallback para o keyring e o
// apaga. Uma leitura que migra, no meio de um "ler, decidir, gravar" de outra
// chamada (generate, import), faz a outra ver "sem wallet" e gravar uma chave
// nova por cima da migrada. Por isso toda leitura e todo "ler, decidir,
// gravar" das wallets seguram este lock.
//
// O `Mutex` não é reentrante: as funções `*_locked` recebem `&WalletGuard` como
// prova de que o lock já está preso (não o tomam de novo), e só as públicas o
// tomam. Ordem global: `vault::lock_vault` antes deste; nada que o segura toma
// o `lock_device_key`.

use std::sync::{Mutex, MutexGuard};

static WALLET_MUTEX: Mutex<()> = Mutex::new(());

/// Prova de que `WALLET_MUTEX` está preso. Solta o lock ao sair de escopo.
pub(crate) struct WalletGuard(#[allow(dead_code)] MutexGuard<'static, ()>);

pub(crate) fn lock_wallets() -> WalletGuard {
    WalletGuard(
        WALLET_MUTEX
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
}

/// Só em teste: o lock fica livre em algum momento dos próximos 500 ms? Outros
/// testes seguram o lock por instantes, então tenta por até 500 ms; `try_lock`
/// com o guard preso dá `WouldBlock`, conferido pelo valor (um mutex
/// envenenado também dá `Err`, e não conta como preso).
#[cfg(test)]
pub(crate) fn becomes_free_within_500ms() -> bool {
    (0..50).any(|_| {
        let held = matches!(
            WALLET_MUTEX.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        );
        if held {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        !held
    })
}

/// Só em teste: o lock está preso agora e continua assim por 500 ms? É o
/// contrário de `becomes_free_within_500ms`: só diz "preso" se ele nunca ficou
/// livre.
#[cfg(test)]
pub(crate) fn stays_held_for_500ms() -> bool {
    !becomes_free_within_500ms()
}
