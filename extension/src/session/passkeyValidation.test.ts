import { describe, expect, it } from 'vitest';
import { isValidPasskey } from './passkeyValidation';

const VALID = {
  rp_id: 'bank.com',
  credential_id_b64: 'Y3JlZA',
  user_handle_b64: 'dXNlcg',
  private_key_hex: 'ab'.repeat(32),
  sign_count: 0,
  created_at: 0,
};

describe('isValidPasskey (P156)', () => {
  it('aceita uma passkey de forma válida', () => {
    expect(isValidPasskey(VALID)).toBe(true);
  });

  it.each([[null], [[]], ['x'], [42], [undefined]])('recusa %p', (value) => {
    expect(isValidPasskey(value)).toBe(false);
  });
});
