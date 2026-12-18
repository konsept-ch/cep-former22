/**
 * Garde-fou d'encodage des sources.
 *
 * Le commit `bbac0fc` (28.04.2026) avait reenregistre `src/helpers/attestations.js` avec ses
 * accents decodes deux fois : l'operateur lisait « Le modÃ¨le d'attestation demandÃ© est
 * introuvable. » dans l'Admin UI. Corrige le 18.12.2026. Ce test echoue si un texte
 * UTF-8 relu en Latin-1 reapparait dans `src/`.
 *
 * docs/90-incidents/2026-12-16-attestation-regeneree-non-remplacee.md
 *
 * Lancement : npm test
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('..', import.meta.url))

// « Ã » suivi d'un octet de continuation UTF-8 (U+0080 a U+00BF), ou « â€ » : la signature
// d'un caractere accentue encode en UTF-8 puis relu en Latin-1 ou Windows-1252.
const MOJIBAKE = /\u00C3[\u0080-\u00BF]|\u00E2\u20AC/

const sources = (dossier) =>
    readdirSync(dossier, { withFileTypes: true }).flatMap((entree) => {
        const chemin = join(dossier, entree.name)
        if (entree.isDirectory()) {
            return sources(chemin)
        }
        return /\.(js|ts|cjs|mjs)$/.test(entree.name) && !entree.name.startsWith('encodage.test.') ? [chemin] : []
    })

test('aucune source de src/ ne contient de texte mal encode', () => {
    const fautifs = sources(SRC).flatMap((fichier) =>
        readFileSync(fichier, 'utf8')
            .split('\n')
            .map((ligne, index) => ({ fichier, ligne: index + 1, texte: ligne.trim() }))
            .filter(({ texte }) => MOJIBAKE.test(texte))
    )

    assert.deepEqual(fautifs, [])
})

test('le motif reconnait bien le defaut de bbac0fc', () => {
    assert.ok(MOJIBAKE.test('Le modÃ¨le'))
    assert.ok(MOJIBAKE.test('a Ã©chouÃ©'))
    assert.ok(!MOJIBAKE.test("Le modèle d'attestation demandé a échoué. À vérifier."))
})
