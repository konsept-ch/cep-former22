/**
 * Tests de non-regression du flux attestation.
 *
 * Ils couvrent les deux defauts corriges le 25.09.2026 :
 *   - la racine de l'espace personnel etait prise par `[0]`, donc au hasard de l'ordre
 *     rendu par MySQL ;
 *   - chaque relance redeposait un PDF, d'ou les attestations en trois ou quatre
 *     exemplaires sur CHE/26/03.
 *
 * docs/90-incidents/investigation_attestations_che_plantes_2026-09.md
 *
 * Lancement : npm test
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    ATTESTATIONS_FOLDER_NAME,
    attestationsEnTrop,
    findAttestationsFolder,
    resolvePersonalRootNode,
} from './attestationsResolvers.js'

describe('resolvePersonalRootNode', () => {
    it('rend le noeud sans parent, meme quand il n est pas le premier de la liste', () => {
        const nodes = [
            { id: 10, parent_id: 7, uuid: 'enfant-a' },
            { id: 7, parent_id: null, uuid: 'racine' },
            { id: 11, parent_id: 7, uuid: 'enfant-b' },
        ]

        assert.equal(resolvePersonalRootNode(nodes).uuid, 'racine')
    })

    it('ne rend pas [0] quand [0] n est pas la racine — c est tout le defaut', () => {
        const nodes = [
            { id: 99, parent_id: 7, uuid: 'un-pdf-depose-precedemment' },
            { id: 7, parent_id: null, uuid: 'racine' },
        ]

        assert.notEqual(resolvePersonalRootNode(nodes).uuid, nodes[0].uuid)
    })

    it('traite parent_id undefined comme une racine', () => {
        assert.equal(resolvePersonalRootNode([{ uuid: 'racine' }]).uuid, 'racine')
    })

    it('choisit la racine la plus ancienne quand il y en a plusieurs', () => {
        // 9 espaces personnels de la base de production portent plusieurs racines.
        const nodes = [
            { id: 900, parent_id: null, uuid: 'racine-recente' },
            { id: 12, parent_id: null, uuid: 'racine-ancienne' },
            { id: 50, parent_id: 12, uuid: 'enfant' },
        ]

        assert.equal(resolvePersonalRootNode(nodes).uuid, 'racine-ancienne')
    })

    it('rend le meme resultat quel que soit l ordre rendu par MySQL', () => {
        const a = { id: 900, parent_id: null, uuid: 'recente' }
        const b = { id: 12, parent_id: null, uuid: 'ancienne' }

        assert.equal(resolvePersonalRootNode([a, b]).uuid, resolvePersonalRootNode([b, a]).uuid)
    })

    it('rend null quand aucun noeud n est une racine', () => {
        assert.equal(resolvePersonalRootNode([{ id: 10, parent_id: 7, uuid: 'enfant' }]), null)
    })

    it('rend null sur une liste vide, null, undefined ou une valeur non tableau', () => {
        for (const entree of [[], null, undefined, {}, 'racine', 0]) {
            assert.equal(resolvePersonalRootNode(entree), null)
        }
    })
})

describe('attestationsEnTrop', () => {
    const ids = (noeuds) => attestationsEnTrop(noeuds).map(({ id }) => id)

    it('garde la plus recente et rend les autres a retirer', () => {
        assert.deepEqual(ids([{ id: 10 }, { id: 42 }, { id: 17 }]), [10, 17])
    })

    it('ne retire rien quand une seule attestation est active', () => {
        assert.deepEqual(ids([{ id: 10 }]), [])
    })

    it('designe le meme PDF a garder quel que soit l ordre rendu par MySQL', () => {
        // Deux regenerations simultanees lisent la base chacune de leur cote : elles doivent
        // garder le meme PDF, sinon chacune retire celui de l'autre ou les garde tous les deux.
        const a = { id: 101 }
        const b = { id: 102 }
        const ancien = { id: 50 }

        assert.deepEqual(ids([ancien, a, b]), [50, 101])
        assert.deepEqual(ids([b, ancien, a]), [50, 101])
    })

    it('reste coherent quand une requete lit avant le depot de l autre', () => {
        // VAL, 18.12.2026 : chaque requete retirait l'ancien PDF et gardait le sien.
        // Requete A, avant le depot de B : elle garde a. Requete B, apres : elle garde b, retire a.
        assert.deepEqual(ids([{ id: 50 }, { id: 101 }]), [50])
        assert.deepEqual(ids([{ id: 101 }, { id: 102 }]), [101])
    })

    it('compare les id comme des nombres, pas comme du texte', () => {
        assert.deepEqual(ids([{ id: '9' }, { id: '10' }]), ['9'])
    })

    it('rend une liste vide sur une entree vide ou non exploitable', () => {
        for (const entree of [[], null, undefined, {}, 'oui']) {
            assert.deepEqual(attestationsEnTrop(entree), [])
        }
    })
})

describe('findAttestationsFolder', () => {
    it('trouve le dossier par son nom exact', () => {
        const resources = [
            { id: 'x', name: 'Autre' },
            { id: 'y', name: ATTESTATIONS_FOLDER_NAME },
        ]

        assert.equal(findAttestationsFolder(resources).id, 'y')
    })

    it('rend null quand le dossier n existe pas encore', () => {
        assert.equal(findAttestationsFolder([{ id: 'x', name: 'Autre' }]), null)
    })

    it('rend null sur une reponse non exploitable', () => {
        for (const entree of [null, undefined, {}, 'Mes attestations']) {
            assert.equal(findAttestationsFolder(entree), null)
        }
    })
})
