import 'dart:convert';

import 'hkdf.dart';

/// Code that identifies the session in the LAN URL without exposing the
/// `sessionId`, from which the content key is derived (P143). Must match
/// `mobile/lib/services/lan_session_token.dart`: unlike the other derivations,
/// which use the bytes of the hex, the input here is the TEXT of the
/// `sessionId` (UTF-8). Vectors in `project/vetores/lan_session_token.py`.
String lanSessionToken(String sessionId) => hkdfSha256(
      ikm: utf8.encode(sessionId),
      salt: utf8.encode('TruthID LAN'),
      info: utf8.encode('path-v1'),
      length: 16,
    ).map((b) => b.toRadixString(16).padLeft(2, '0')).join();
