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
// tomam. Quando os dois são tomados, a ordem é `vault::lock_vault` e depois
// este; nenhum caminho toma o `lock_device_key` com ele preso.

use std::sync::{Mutex, MutexGuard};

static WALLET_MUTEX: Mutex<()> = Mutex::new(());

// Só em teste: quantos `WalletGuard` ESTA thread segura agora. Os testes de lock
// perguntam "a minha thread segura o lock neste ponto?" em vez de espiar o
// mutex de fora: `try_lock` não distingue quem o segura, e outro teste que
// pegasse o lock no instante em que a mutação o solta faria a mutação passar
// por coincidência.
#[cfg(test)]
thread_local! {
    static HELD_BY_THIS_THREAD: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Prova de que `WALLET_MUTEX` está preso. Solta o lock ao sair de escopo.
pub(crate) struct WalletGuard(#[allow(dead_code)] MutexGuard<'static, ()>);

pub(crate) fn lock_wallets() -> WalletGuard {
    let guard = WALLET_MUTEX
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    #[cfg(test)]
    HELD_BY_THIS_THREAD.with(|held| held.set(held.get() + 1));
    WalletGuard(guard)
}

#[cfg(test)]
impl Drop for WalletGuard {
    fn drop(&mut self) {
        HELD_BY_THIS_THREAD.with(|held| held.set(held.get() - 1));
    }
}

/// Só em teste: esta thread segura o lock das wallets agora? É a pergunta das
/// costuras `after_*`: depende só do guard desta thread (um `drop(guard)`
/// antecipado, ou um guard que nunca existiu, dá `false`), não de outros
/// testes que usem o lock em paralelo.
#[cfg(test)]
pub(crate) fn held_by_this_thread() -> bool {
    HELD_BY_THIS_THREAD.with(|held| held.get() > 0)
}
