#!/usr/bin/env python3
"""Vetor do ack do PUT na rede local (P152), por uma implementação independente (só stdlib).

    python3 -I project/vetores/lan_put_ack.py

Imprime o ack de cada (sessionId, corpo) abaixo. Os valores estão fixados nos testes da
extensão, do celular e do SDK Dart (o ack vai no cabeçalho `X-TruthID-Ack` da resposta 200
do `RemoteSignerLanServer.receiveOnce`). O CI não roda este script.
HMAC-SHA256(key = bytes UTF-8 do `sessionId`, msg = b"TruthID LAN PUT ack v1" + corpo),
32 bytes em hex minúsculo. A chave é o `sessionId` (só quem leu o QR o conhece), nunca
`lanSessionToken` (esse vai na URL em HTTP claro).
"""

import hashlib
import hmac

LABEL = b"TruthID LAN PUT ack v1"


def lan_put_ack(session_id: str, body: bytes) -> str:
    return hmac.new(session_id.encode("utf-8"), LABEL + body, hashlib.sha256).hexdigest()


VECTORS = [
    ("000102030405060708090a0b0c0d0e0f", bytes([9, 8, 7])),
    ("000102030405060708090a0b0c0d0e0f", bytes([4, 5, 6])),
    ("ffffffffffffffffffffffffffffffff", bytes([9, 8, 7])),
    ("abc123", bytes([9, 8, 7, 6, 5])),
    ("000102030405060708090a0b0c0d0e0f", b""),
]

for session_id, body in VECTORS:
    print(f"{session_id} {body.hex()} -> {lan_put_ack(session_id, body)}")
