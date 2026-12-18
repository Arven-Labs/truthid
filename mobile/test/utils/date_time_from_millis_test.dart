import 'package:flutter_test/flutter_test.dart';

import 'package:truthid_mobile/utils/date_time_from_millis.dart';

void main() {
  group('dateTimeFromMillisOrNull', () {
    test('converte um timestamp representável', () {
      const ms = 1700000000000;
      expect(dateTimeFromMillisOrNull(ms)!.millisecondsSinceEpoch, ms);
    });

    test('aceita os limites exatos da faixa de DateTime', () {
      expect(
        dateTimeFromMillisOrNull(8640000000000000)!.millisecondsSinceEpoch,
        8640000000000000,
      );
      expect(
        dateTimeFromMillisOrNull(-8640000000000000)!.millisecondsSinceEpoch,
        -8640000000000000,
      );
    });

    test('devolve null fora da faixa em vez de lançar', () {
      expect(dateTimeFromMillisOrNull(8640000000000001), isNull);
      expect(dateTimeFromMillisOrNull(-8640000000000001), isNull);
    });
  });
}
