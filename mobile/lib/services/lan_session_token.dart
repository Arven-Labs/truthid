import 'dart:convert';

import 'hkdf_util.dart';

/// Código que identifica a sessão na URL da rede local sem expor o `sessionId`,
/// do qual sai a chave do conteúdo cifrado (P143). Não volta ao `sessionId`,
/// desde que ele seja aleatório (os dos nossos clientes têm 128 bits).
///
/// Quem envia precisa derivar igual. Diferente das outras derivações, que usam
/// os bytes do hex, a entrada aqui é o TEXTO exato do `sessionId` do QR (UTF-8).
/// Vetores em `project/vetores/lan_session_token.py`.
String lanSessionToken(String sessionId) => hkdfSha256(
      ikm: utf8.encode(sessionId),
      salt: utf8.encode('TruthID LAN'),
      info: utf8.encode('path-v1'),
      length: 16,
    ).map((b) => b.toRadixString(16).padLeft(2, '0')).join();
