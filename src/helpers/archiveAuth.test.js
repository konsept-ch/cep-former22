/**
 * Connexion sans code par e-mail, reservee a l'environnement d'archive.
 *
 * Le risque a couvrir : que le reglage s'active ailleurs que sur l'archive. En production
 * il supprimerait la verification du code par e-mail.
 *
 * docs/60-infra-run/environnement-archive.md
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isEmailCodeSkipped } from './archiveAuth.js'

describe('isEmailCodeSkipped', () => {
    it("s'active sur l'archive : reglage pose et ARCHIVE_MODE=1", () => {
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'true', ARCHIVE_MODE: '1' }), true)
    })

    it('reste inactif hors archive, meme si le reglage est pose par erreur', () => {
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'true', ARCHIVE_MODE: '0' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'true' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'true', ARCHIVE_MODE: '' }), false)
    })

    it("reste inactif sur l'archive tant que le reglage n'est pas pose", () => {
        assert.equal(isEmailCodeSkipped({ ARCHIVE_MODE: '1' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'false', ARCHIVE_MODE: '1' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: '1', ARCHIVE_MODE: '1' }), false)
    })

    it('ne se laisse pas activer par une valeur approximative', () => {
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'TRUE', ARCHIVE_MODE: '1' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: ' true', ARCHIVE_MODE: '1' }), false)
        assert.equal(isEmailCodeSkipped({ ARCHIVE_SKIP_EMAIL_CODE: 'true', ARCHIVE_MODE: '2' }), false)
    })
})
