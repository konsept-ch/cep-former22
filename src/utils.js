import { v4 as uuidv4 } from 'uuid'

import { app, prisma } from '.'
import { winstonLogger } from './winston'

export const attestationTemplateFilesDest = '/data/uploads/attestation-templates'
export const contractTemplateFilesDest = '/data/uploads/contract-templates'
export const contractFilesDest = '/data/uploads/contracts'

import { isEmailCodeSkipped } from './helpers/archiveAuth'
import { formatDate } from './helpers/formatDate'

export { formatDate }

export const LOG_STATUSES = {
    PENDING: 'Pending',
    COMPLETE: 'Complete',
    FAIL: 'Fail',
}

export const LOG_TYPES = {
    FORMATION: 'Formation',
    INSCRIPTION: 'Inscription',
    SESSION: 'Session',
    TEMPLATE: 'Model',
    ORGANISATION: 'Organisation',
    USER: 'Utilisateur',
    INVOICE: 'Facture',
    ATTESTATION: 'Attestation',
    CONTRACT: 'Contrat',
    CONTRACT_TEMPLATE: 'ContratTemplate',
    EVALUATION_TEMPLATE: 'EvaluationTemplate',
}

// TODO: named params
export const createService = (
    method,
    url,
    handlerFunction,
    logHelper,
    router = app,
    middlewareFunction = (req, res, next) => {
        next()
    }
) => {
    router[method](url, middlewareFunction, async (req, res) => {
        let logId
        try {
            if (logHelper) {
                const email = req.headers['x-login-email-address']
                const user = await prisma.claro_user.findUnique({
                    select: {
                        first_name: true,
                        last_name: true,
                    },
                    where: {
                        mail: email,
                    },
                })

                const log = await prisma.former22_log.create({
                    data: {
                        logId: uuidv4(),
                        userEmail: `${user.first_name.trim()} ${user.last_name.trim()} <${email}>`,
                        entityType: logHelper.entityType,
                        // dateAndTime: new Date().toISOString().slice(0, 19).replace('T', ' '),
                        dateAndTime: new Date(),
                        actionStatus: LOG_STATUSES.PENDING,
                    },
                })

                logId = log.id
            }

            winstonLogger.http(
                `Request to path ${req.route.path}. Date and time: ${formatDate({
                    dateObject: new Date(),
                    isDateVisible: true,
                    isFullTimeVisible: true,
                })}. Time stamp: ${Date.now()}`
            )

            const logPayload = await handlerFunction(req, res)

            if (logHelper && logPayload) {
                await prisma.former22_log.update({
                    where: { id: logId },
                    data: {
                        entityName: logPayload.entityName,
                        entityId: logPayload.entityId || 'no-id',
                        actionName: logPayload.actionName,
                        actionStatus: LOG_STATUSES.COMPLETE,
                    },
                })
            }
        } catch (error) {
            winstonLogger.error(
                `${req.method} request to ${req.originalUrl} failed. IP: ${req.ip} Response code: ${
                    error.status || 500
                }, response message: ${error.message}. Date and time: ${formatDate({
                    dateObject: new Date(),
                    isDateVisible: true,
                    isFullTimeVisible: true,
                })}. Time stamp: ${Date.now()}`
            )
            if (error.context) {
                winstonLogger.error(`Error context: ${JSON.stringify(error.context)}`)
            }
            winstonLogger.error(error.stack)

            // Si la base est en panne, cette ecriture echoue a son tour : sans ce try/catch, l'erreur
            // sortait du handler et la requete restait sans reponse (« Failed to fetch » cote Admin UI).
            if (logHelper && logId != null) {
                try {
                    await prisma.former22_log.update({
                        where: { id: logId },
                        data: {
                            actionStatus: LOG_STATUSES.FAIL,
                            entityName: error.message,
                            actionName: error.stack,
                        },
                    })
                } catch (logError) {
                    winstonLogger.error(`Could not mark log ${logId} as failed: ${logError.message}`)
                }
            }

            if (!res.headersSent) {
                res.status(500).send({ message: 'Erreur de serveur' })
            }
        }
    })
}

export const getLogDescriptions = {
    formation: ({ isUpdatedDetails }) => (isUpdatedDetails ? `Updated course details` : 'Updated description'),
    inscription: ({ originalStatus, newStatus }) => `Changed status from "${originalStatus}" to "${newStatus}"`,
    user: ({ shouldReceiveSms, fullName }) =>
        shouldReceiveSms ? `${fullName} will receive SMSes` : `${fullName} will not receive SMSes`,
}

export const addHours = ({ numOfHours, oldDate }) => new Date(oldDate.getTime() + numOfHours * 60 * 60 * 1000)

export const checkAuth = async ({ email, code, token }) => {
    const authPair = await prisma.former22_auth_codes.findUnique({
        where: { email },
        select: {
            code: true,
        },
    })
    // Archive : le code n'est jamais envoye, seul le jeton compte (helpers/archiveAuth.js)
    if (process.env.NODE_ENV === 'production' && !isEmailCodeSkipped() && authPair?.code !== code) return false

    const userApiToken = await prisma.claro_api_token.findMany({
        where: { claro_user: { mail: email } },
        select: {
            token: true,
            is_locked: true,
            claro_user: {
                select: {
                    claro_user_role: {
                        select: {
                            claro_role: {
                                select: {
                                    translation_key: true,
                                },
                            },
                        },
                    },
                    claro_user_group: {
                        select: {
                            claro_group: {
                                select: {
                                    claro_group_role: {
                                        select: {
                                            claro_role: {
                                                select: {
                                                    translation_key: true,
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    })

    return (
        userApiToken.find(
            (apiToken) =>
                apiToken.token === token &&
                !apiToken.is_locked &&
                (apiToken.claro_user?.claro_user_role.some((role) => role.claro_role.translation_key === 'admin') ||
                    apiToken.claro_user?.claro_user_group.some((group) =>
                        group.claro_group.claro_group_role.some((role) => role.claro_role.translation_key === 'admin')
                    ))
        ) != null
    )
}

export const mapStatusToValidationType = {
    0: 'En attente',
    1: 'Refusée par RH',
    2: 'Validée par RH',
    3: 'Validée sur quota par RH',
    4: 'Annulé',
}

export const authMiddleware = async (req, res, next) => {
    if (
        !['x-login-email-address', 'x-login-email-code', 'x-login-token'].every((property) =>
            Object.hasOwn(req.headers, property)
        )
    ) {
        res.status(401).send({ error: "Vous n'avez pas les droits nécessaires" })
        return
    }

    const email = req.headers['x-login-email-address'].trim()
    const code = req.headers['x-login-email-code'].trim()
    const token = req.headers['x-login-token'].trim()

    // Une erreur de base (mot de passe change, MySQL injoignable) n'etait pas rattrapee : la
    // promesse rejetee laissait la requete sans reponse, et l'Admin UI affichait « Failed to
    // fetch » sans autre indice. On repond 503, et la cause reste dans les logs.
    let isAuthenticated
    try {
        isAuthenticated = await checkAuth({ email, code, token })
    } catch (error) {
        winstonLogger.error(`Authentication check failed for ${req.method} ${req.originalUrl}: ${error.message}`)
        res.status(503).send({ error: 'Service momentanément indisponible, veuillez réessayer dans quelques instants' })
        return
    }

    if (isAuthenticated) {
        next()
    } else {
        res.status(401).send({ error: "Vous n'avez pas les droits nécessaires" })
        return
        // throw new Error('Incorrect token and code for this email')
    }
}

export const isArchiveMode = parseInt(process.env.ARCHIVE_MODE)

export const yearMinusOne = () => new Date(new Date().getFullYear() - 1, 0, 1)

export const buildArchiveCondition = (recentDate) => (isArchiveMode ? { lte: recentDate } : { gt: recentDate })
