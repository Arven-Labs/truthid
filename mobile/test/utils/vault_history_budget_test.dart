import 'package:flutter_test/flutter_test.dart';

import 'package:truthid_mobile/utils/vault_history_budget.dart';

// Copiados de contracts/src/VaultRegistry.sol (MAX_HISTORY = 1000) e da
// decisão do dono (aviso a partir de 900). Nenhum teste lê o .sol: se o
// contrato mudar, este arquivo não avisa.
void main() {
  test('o teto é o do contrato e o aviso começa 100 antes', () {
    expect(vaultMaxHistory, 1000);
    expect(vaultHistoryWarnAt, 900);
  });

  test('classifica cada versão', () {
    final casos = <(String, int?, VaultHistoryStatus)>[
      ('sem leitura ainda (null)', null, VaultHistoryStatus.ok),
      ('vault novo (0)', 0, VaultHistoryStatus.ok),
      ('899 (último sem aviso)', 899, VaultHistoryStatus.ok),
      ('900 (primeiro com aviso)', 900, VaultHistoryStatus.warn),
      (
        '999 (última publicação possível ainda por vir)',
        999,
        VaultHistoryStatus.warn,
      ),
      ('1000 (cheio: a 1001ª reverte)', 1000, VaultHistoryStatus.full),
      ('acima do teto', 1001, VaultHistoryStatus.full),
    ];

    final errados = casos
        .where((c) => vaultHistoryStatus(c.$2) != c.$3)
        .map(
          (c) =>
              '${c.$1}: ${c.$2} -> esperado ${c.$3}, veio '
              '${vaultHistoryStatus(c.$2)}',
        )
        .toList();
    expect(errados, isEmpty, reason: errados.join('\n'));
  });

  test('diz quantas publicações faltam e nunca fica negativo', () {
    final casos = <(String, int?, int)>[
      ('sem leitura', null, 1000),
      ('vault novo', 0, 1000),
      ('900', 900, 100),
      ('999', 999, 1),
      ('1000', 1000, 0),
      ('1001', 1001, 0),
    ];

    final errados = casos
        .where((c) => vaultHistoryRemaining(c.$2) != c.$3)
        .map(
          (c) =>
              '${c.$1}: ${c.$2} -> esperado ${c.$3}, veio '
              '${vaultHistoryRemaining(c.$2)}',
        )
        .toList();
    expect(errados, isEmpty, reason: errados.join('\n'));
  });
}
