/**
 * Connexion a l'Admin UI de l'environnement d'archive, sans code par e-mail.
 *
 * L'archive n'envoie aucun e-mail : son `MAILER_HOST_URL` vise une adresse qui ne repond
 * pas. Le code de connexion ne peut donc jamais arriver, et l'Admin UI reste bloque sur
 * l'ecran « 1/2 - Votre courriel ». Sur l'archive seulement, la connexion repose alors sur
 * le jeton d'API Claroline, que seul un administrateur connecte a l'archive peut creer.
 *
 * Deux conditions, toutes deux necessaires :
 * - `ARCHIVE_SKIP_EMAIL_CODE=true` ;
 * - `ARCHIVE_MODE=1`.
 * La production et VAL ne tournent jamais en `ARCHIVE_MODE=1` : le reglage, pose par
 * erreur, y reste sans effet et le code par e-mail continue d'etre exige.
 *
 * docs/60-infra-run/environnement-archive.md
 */
export const isEmailCodeSkipped = (env = process.env) =>
    env.ARCHIVE_SKIP_EMAIL_CODE === 'true' && parseInt(env.ARCHIVE_MODE, 10) === 1
