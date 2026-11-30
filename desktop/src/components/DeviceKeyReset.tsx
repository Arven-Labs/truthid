// ESQUELETO (P112, PR b): botão e confirmação para redefinir a device key
// inválida (comando Rust `device_key_reset`).
export function DeviceKeyReset({ onReset }: { onReset: (address: string) => void }) {
  void onReset;
  return null;
}
