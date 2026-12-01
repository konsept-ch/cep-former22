import { Router } from 'express'
import { customAlphabet } from 'nanoid'

import { prisma } from '..'
import { isEmailCodeSkipped } from '../helpers/archiveAuth'
import { sendEmail } from '../sendEmail'
import { checkAuth, createService } from '../utils'

const nanoid = customAlphabet('1234567890', 6)

export const authRouter = Router()

if (isEmailCodeSkipped()) {
    // eslint-disable-next-line no-console
    console.warn('[auth] Archive : connexion sans code par e-mail (ARCHIVE_SKIP_EMAIL_CODE et ARCHIVE_MODE=1)')
}

createService(
    'post',
    '/sendCode',
    async (req, res) => {
        // Archive : aucun e-mail ne part, la connexion repose sur le jeton (helpers/archiveAuth.js)
        if (isEmailCodeSkipped()) {
            res.json({
                message: "Archive : aucun code n'est envoyé. Saisissez un code quelconque et votre token.",
            })

            return
        }

        const email = req.body.email?.trim()

        const code = nanoid() //=> "123456"

        const sendTimestamp = Date.now()

        await prisma.former22_auth_codes.upsert({
            where: { email },
            update: { code, sendTimestamp },
            create: { email, code, sendTimestamp },
        })

        await sendEmail({
            to: email,
            subject: "Code temporaire d'authentification",
            html_body: `<h2>Code temporaire d'authentification</h2><p>${code}</p>`,
        })

        res.json({
            message: 'Code de vérification envoyé',
        })
    },
    null,
    authRouter
)

createService(
    'post',
    '/checkCodeAndToken',
    async (req, res) => {
        const email = req.body.email?.trim()
        const token = req.body.token?.trim()
        const code = req.body.code?.trim()

        const isAuthenticated = await checkAuth({ email, code, token })
        res.json({
            message: isAuthenticated
                ? 'Connexion réussie'
                : "Votre token n'est pas trouvé dans Claroline ou n'est pas associé à votre compte, ou votre code e-mail n'est pas correct",
            severity: isAuthenticated ? 'success' : 'error',
            authenticated: isAuthenticated,
        })
    },
    null,
    authRouter
)
