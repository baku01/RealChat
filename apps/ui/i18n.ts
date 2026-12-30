import { useSyncExternalStore } from "react";
import type { ErrorCode } from "@lume/contracts";

const pt = {
  email: "E-mail",
  password: "Senha",
  accessKey: "Chave de acesso",
  signIn: "Entrar",
  signOut: "Sair",
  save: "Salvar",
  cancel: "Cancelar",
  close: "Fechar",
  retry: "Tentar de novo",
  loading: "Carregando…",
  loadMore: "Carregar mais",
  copy: "Copiar",
  copied: "Copiado",
  never: "Nunca",
  account: "Conta",
  changePassword: "Alterar senha",
  currentPassword: "Senha atual",
  newPassword: "Nova senha",
  repeatPassword: "Repita a nova senha",
  passwordHint: "No mínimo 12 caracteres.",
  passwordMismatch: "As senhas não são iguais.",
  passwordChanged: "Senha alterada. As outras sessões foram encerradas.",
  mustChangeTitle: "Crie sua senha",
  mustChangeText: "A senha atual é provisória. Escolha uma nova para continuar.",
  theme: "Tema",
  themeSystem: "Do sistema",
  themeLight: "Claro",
  themeDark: "Escuro",
  language: "Idioma",
  // Aplicativo
  connectTitle: "Entrar no Lume",
  connectText: "Use o endereço e a chave de acesso que o administrador enviou.",
  server: "Endereço do servidor",
  serverHint: "Exemplo: lume.empresa.com",
  serverInvalid: "Informe um endereço HTTPS válido.",
  signedInAs: "Você entrou como",
  preferences: "Preferências",
  checkingSession: "Verificando sua sessão…",
  sessionEnded: "Sua sessão terminou. Entre de novo.",
  keychainFailed: "Não foi possível usar o cofre de senhas do sistema. Você precisará entrar de novo ao reabrir o app.",
  // Painel
  adminTitle: "Administração",
  users: "Usuários",
  keys: "Chaves de acesso",
  audit: "Auditoria",
  name: "Nome",
  role: "Função",
  roleAdmin: "Administrador",
  roleUser: "Usuário",
  status: "Situação",
  active: "Ativo",
  inactive: "Desativado",
  lastLogin: "Último acesso",
  newUser: "Novo usuário",
  editUser: "Editar usuário",
  initialPassword: "Senha provisória",
  initialPasswordHint: "No mínimo 12 caracteres. O usuário cria a própria no primeiro acesso.",
  resetPassword: "Nova senha provisória",
  resetPasswordHint: "Deixe em branco para manter a atual. Se preencher, as sessões abertas são encerradas.",
  enable: "Ativar",
  disable: "Desativar",
  delete: "Excluir",
  edit: "Editar",
  deleteUserTitle: "Excluir usuário?",
  deleteUserText: "A conta e as chaves vinculadas a ela serão apagadas. Não é possível desfazer.",
  you: "você",
  newKey: "Nova chave",
  label: "Identificação",
  labelHint: "Exemplo: Notebook da recepção",
  keyOwner: "Quem pode usar",
  anyUser: "Qualquer usuário",
  expires: "Validade",
  expiresHint: "Deixe em branco para não vencer.",
  noExpiry: "Não vence",
  key: "Chave",
  lastUsed: "Último uso",
  keyValid: "Válida",
  keyExpired: "Vencida",
  keyRevoked: "Revogada",
  revoke: "Revogar",
  revokeTitle: "Revogar chave?",
  revokeText: "Quem entrou com ela perde o acesso na hora. Não é possível desfazer.",
  editExpiry: "Alterar validade",
  keyCreatedTitle: "Chave criada",
  keyCreatedText: "Copie agora. Ela não será exibida de novo.",
  noKeys: "Nenhuma chave ainda. Crie uma para que os usuários possam entrar no aplicativo.",
  noAudit: "Nenhum registro para este filtro.",
  when: "Quando",
  who: "Quem",
  action: "Ação",
  details: "Detalhes",
  allActions: "Todas as ações",
  "action.login.succeeded": "Login",
  "action.login.failed": "Login recusado",
  "action.logout": "Saída",
  "action.password.changed": "Senha alterada",
  "action.user.created": "Usuário criado",
  "action.user.updated": "Usuário alterado",
  "action.user.deleted": "Usuário excluído",
  "action.key.created": "Chave criada",
  "action.key.updated": "Validade alterada",
  "action.key.revoked": "Chave revogada",
  // Erros
  "error.network": "Não foi possível falar com o servidor. Verifique o endereço e a conexão.",
  "error.invalid_request": "Confira os dados informados.",
  "error.invalid_credentials": "Dados de acesso incorretos ou sem permissão.",
  "error.wrong_password": "A senha atual está incorreta.",
  "error.same_password": "A nova senha precisa ser diferente da atual.",
  "error.unauthenticated": "Sua sessão terminou. Entre de novo.",
  "error.forbidden": "Você não tem permissão para isso.",
  "error.password_change_required": "Crie uma nova senha para continuar.",
  "error.rate_limited": "Muitas tentativas. Aguarde 15 minutos.",
  "error.email_in_use": "Já existe um usuário com este e-mail.",
  "error.last_admin": "É preciso manter pelo menos um administrador ativo.",
  "error.own_account": "Você não pode fazer isso na sua própria conta por aqui.",
  "error.key_revoked": "Esta chave já foi revogada.",
  "error.not_found": "Item não encontrado. Atualize a página.",
  "error.internal": "O servidor encontrou um erro. Tente de novo.",
};

export type MessageKey = keyof typeof pt;

const en: Record<MessageKey, string> = {
  email: "Email",
  password: "Password",
  accessKey: "Access key",
  signIn: "Sign in",
  signOut: "Sign out",
  save: "Save",
  cancel: "Cancel",
  close: "Close",
  retry: "Try again",
  loading: "Loading…",
  loadMore: "Load more",
  copy: "Copy",
  copied: "Copied",
  never: "Never",
  account: "Account",
  changePassword: "Change password",
  currentPassword: "Current password",
  newPassword: "New password",
  repeatPassword: "Repeat the new password",
  passwordHint: "At least 12 characters.",
  passwordMismatch: "The passwords don't match.",
  passwordChanged: "Password changed. Your other sessions were ended.",
  mustChangeTitle: "Create your password",
  mustChangeText: "Your current password is temporary. Choose a new one to continue.",
  theme: "Theme",
  themeSystem: "System",
  themeLight: "Light",
  themeDark: "Dark",
  language: "Language",
  connectTitle: "Sign in to Lume",
  connectText: "Use the address and access key your administrator sent you.",
  server: "Server address",
  serverHint: "Example: lume.company.com",
  serverInvalid: "Enter a valid HTTPS address.",
  signedInAs: "Signed in as",
  preferences: "Preferences",
  checkingSession: "Checking your session…",
  sessionEnded: "Your session ended. Sign in again.",
  keychainFailed: "The system keychain is unavailable. You'll need to sign in again when you reopen the app.",
  adminTitle: "Administration",
  users: "Users",
  keys: "Access keys",
  audit: "Audit log",
  name: "Name",
  role: "Role",
  roleAdmin: "Administrator",
  roleUser: "User",
  status: "Status",
  active: "Active",
  inactive: "Disabled",
  lastLogin: "Last sign-in",
  newUser: "New user",
  editUser: "Edit user",
  initialPassword: "Temporary password",
  initialPasswordHint: "At least 12 characters. The user creates their own at first sign-in.",
  resetPassword: "New temporary password",
  resetPasswordHint: "Leave blank to keep the current one. Setting it ends open sessions.",
  enable: "Enable",
  disable: "Disable",
  delete: "Delete",
  edit: "Edit",
  deleteUserTitle: "Delete user?",
  deleteUserText: "The account and its access keys will be deleted. This can't be undone.",
  you: "you",
  newKey: "New key",
  label: "Label",
  labelHint: "Example: Front desk laptop",
  keyOwner: "Who can use it",
  anyUser: "Any user",
  expires: "Expires",
  expiresHint: "Leave blank for no expiry.",
  noExpiry: "No expiry",
  key: "Key",
  lastUsed: "Last used",
  keyValid: "Valid",
  keyExpired: "Expired",
  keyRevoked: "Revoked",
  revoke: "Revoke",
  revokeTitle: "Revoke key?",
  revokeText: "Anyone signed in with it loses access immediately. This can't be undone.",
  editExpiry: "Change expiry",
  keyCreatedTitle: "Key created",
  keyCreatedText: "Copy it now. It won't be shown again.",
  noKeys: "No keys yet. Create one so users can sign in to the app.",
  noAudit: "No entries for this filter.",
  when: "When",
  who: "Who",
  action: "Action",
  details: "Details",
  allActions: "All actions",
  "action.login.succeeded": "Sign-in",
  "action.login.failed": "Sign-in refused",
  "action.logout": "Sign-out",
  "action.password.changed": "Password changed",
  "action.user.created": "User created",
  "action.user.updated": "User updated",
  "action.user.deleted": "User deleted",
  "action.key.created": "Key created",
  "action.key.updated": "Expiry changed",
  "action.key.revoked": "Key revoked",
  "error.network": "Couldn't reach the server. Check the address and your connection.",
  "error.invalid_request": "Check the information you entered.",
  "error.invalid_credentials": "Sign-in details are incorrect or not allowed.",
  "error.wrong_password": "The current password is incorrect.",
  "error.same_password": "The new password must be different from the current one.",
  "error.unauthenticated": "Your session ended. Sign in again.",
  "error.forbidden": "You don't have permission to do that.",
  "error.password_change_required": "Create a new password to continue.",
  "error.rate_limited": "Too many attempts. Wait 15 minutes.",
  "error.email_in_use": "A user with this email already exists.",
  "error.last_admin": "Keep at least one active administrator.",
  "error.own_account": "You can't do that to your own account here.",
  "error.key_revoked": "This key has already been revoked.",
  "error.not_found": "Item not found. Refresh the page.",
  "error.internal": "The server hit an error. Try again.",
};

export type Language = "pt" | "en";
export type Theme = "system" | "light" | "dark";

interface Preferences {
  language: Language;
  theme: Theme;
}

const STORAGE = "lume.preferences";
const listeners = new Set<() => void>();

function load(): Preferences {
  const fallback: Preferences = {
    language: navigator.language.toLowerCase().startsWith("pt") ? "pt" : "en",
    theme: "system",
  };
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE) ?? "{}");
    if (typeof saved !== "object" || saved === null) return fallback;
    const { language, theme } = saved as Partial<Preferences>;
    return {
      language: language === "pt" || language === "en" ? language : fallback.language,
      theme: theme === "light" || theme === "dark" ? theme : fallback.theme,
    };
  } catch {
    return fallback;
  }
}

let preferences = load();

function apply(): void {
  document.documentElement.lang = preferences.language === "pt" ? "pt-BR" : "en";
  if (preferences.theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = preferences.theme;
}
apply();

export function setPreferences(change: Partial<Preferences>): void {
  preferences = { ...preferences, ...change };
  localStorage.setItem(STORAGE, JSON.stringify(preferences));
  apply();
  for (const listener of listeners) listener();
}

export function usePreferences(): Preferences {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => preferences,
  );
}

export function useText() {
  const { language } = usePreferences();
  const messages = language === "pt" ? pt : en;
  const locale = language === "pt" ? "pt-BR" : "en";
  return {
    t: (key: MessageKey): string => messages[key],
    error: (code: ErrorCode | "network"): string => messages[`error.${code}`],
    date: (iso: string | null): string =>
      iso ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(iso)) : messages.never,
    /** Ações novas no servidor aparecem com o nome técnico até ganharem tradução. */
    action: (name: string): string => (messages as Record<string, string>)[`action.${name}`] ?? name,
  };
}
