/**
 * Resolutions pures du flux attestation, isolees pour etre testables sans base ni serveur.
 *
 * Ce module ne doit rien importer : `helpers/attestations.js` tire `prisma` depuis `..`,
 * donc l'importer demarre l'application Express entiere. Les tests de non-regression
 * ciblent ce fichier-ci.
 *
 * Contexte : docs/90-incidents/investigation_attestations_che_plantes_2026-09.md
 */

export const ATTESTATIONS_FOLDER_NAME = 'Mes attestations'

/**
 * Rend la racine de l'espace personnel parmi les noeuds d'un workspace.
 *
 * `claro_workspace.claro_resource_node` porte TOUS les noeuds du workspace, pas sa racine.
 * L'ancien code prenait `[0]`, ce qui revient a faire confiance a l'ordre de stockage de
 * MySQL. La racine est le noeud sans parent.
 *
 * @param {Array<{ parent_id: number|null, uuid: string }>|null|undefined} nodes
 * @returns {object|null}
 */
export const resolvePersonalRootNode = (nodes) => {
    if (!Array.isArray(nodes)) {
        return null
    }

    const racines = nodes.filter(({ parent_id: parentId }) => parentId == null)

    if (racines.length === 0) {
        return null
    }

    // 9 espaces personnels de la base de production portent plusieurs racines, jusqu'a
    // quatre. Prendre la premiere rendue resterait arbitraire : on retient la plus
    // ancienne, seul choix reproductible.
    return racines.reduce((plusAncienne, candidate) =>
        Number(candidate.id) < Number(plusAncienne.id) ? candidate : plusAncienne
    )
}

/**
 * Rend les attestations a retirer : toutes les attestations actives de la session, sauf la
 * plus recente (le plus grand `id`, auto-incremente par MySQL).
 *
 * La regle est la meme pour chaque requete, quel que soit le moment ou elle lit la base :
 * deux regenerations simultanees designent donc le meme PDF a garder, et il n'en reste qu'un.
 * La version du 17.12.2026 retirait les PDF vus AVANT le depot : chaque requete retirait
 * l'ancien et gardait le sien, d'ou deux PDF actifs (constate sur VAL le 18.12.2026).
 *
 * Jusqu'au 17.12.2026, une attestation deja presente etait gardee telle quelle : regenerer
 * apres avoir corrige un modele ne deposait rien, et l'ecran affichait quand meme un succes.
 * docs/90-incidents/2026-12-16-attestation-regeneree-non-remplacee.md
 *
 * @param {Array<{ id: number|string }>|null|undefined} noeuds attestations actives de la session
 * @returns {object[]}
 */
export const attestationsEnTrop = (noeuds) => {
    if (!Array.isArray(noeuds) || noeuds.length < 2) {
        return []
    }

    const plusRecente = noeuds.reduce((retenue, candidate) =>
        Number(candidate.id) > Number(retenue.id) ? candidate : retenue
    )

    return noeuds.filter((noeud) => noeud !== plusRecente)
}

/**
 * Rend le dossier `Mes attestations` parmi les enfants de la racine personnelle.
 *
 * @param {Array<{ name: string }>|null|undefined} resources
 * @returns {object|null}
 */
export const findAttestationsFolder = (resources) => {
    if (!Array.isArray(resources)) {
        return null
    }

    return resources.find(({ name }) => name === ATTESTATIONS_FOLDER_NAME) ?? null
}
