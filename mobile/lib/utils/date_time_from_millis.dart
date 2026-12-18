/// Converte unix milliseconds de um payload não confiável (QR/deep link) para
/// [DateTime], devolvendo `null` quando o valor está fora da faixa
/// representável em vez de lançar `RangeError` (P121).
DateTime? dateTimeFromMillisOrNull(int ms) {
  try {
    return DateTime.fromMillisecondsSinceEpoch(ms);
  } on ArgumentError {
    return null;
  }
}
