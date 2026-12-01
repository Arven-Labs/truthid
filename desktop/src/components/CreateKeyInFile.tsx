// ESQUELETO (P117, item 7, wallets): confirmação para criar uma chave em
// arquivo, para quem não tem keyring. A implementação vem depois dos testes;
// por ora não renderiza nada.
export type CreateKeyInFileTexts = {
  button: string;
  title: string;
  body: string;
  ack: string;
  cancel: string;
  confirm: string;
  creating: string;
  error: (error: string) => string;
};

export function CreateKeyInFile(_props: {
  command: string;
  onCreated: (address: string) => void;
  texts: CreateKeyInFileTexts;
}) {
  return null;
}
