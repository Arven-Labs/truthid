// Mensagem do Rust (`get_or_create_device_key` e `device_address_from_priv_hex`)
// quando a chave do device guardada não tem 32 bytes: `device key must be 32
// bytes, got N`. Só esse erro leva ao botão de redefinir (P112); `hash must be
// 32 bytes` e os erros de keyring não.
const INVALID_DEVICE_KEY = /device key must be 32 bytes, got \d+/;

export function isInvalidDeviceKeyError(message: string): boolean {
  return INVALID_DEVICE_KEY.test(message);
}

// ESQUELETO (P117, item 7): ainda não reconhece nada.
export function isKeyringUnavailableError(_message: string): boolean {
  return false;
}
