import { v4 as uuidv4 } from 'uuid'
import { File, FormData } from 'node-fetch'
import PizZip from 'pizzip'
import Docxtemplater from 'docxtemplater'
import fs from 'fs'
import path from 'path'
import { prisma } from '..'
import { callApi } from '../callApi'
import { attestationTemplateFilesDest } from '../utils'
import { winstonLogger } from '../winston'
import { convertDocxToPdf } from './libreOffice'
import { creerAvecRepriseSurConflit } from './conflitSlug'
import {
    ATTESTATIONS_FOLDER_NAME,
    attestationsEnTrop,
    findAttestationsFolder,
    resolvePersonalRootNode,
} from './attestationsResolvers'
import { assurerEspacePersonnel } from './espacePersonnel'
import { getAttestationDates } from './attestationDates'

// Meme selection que les routes appelantes (`routes/inscriptions.js`,
// `routes/attestations.js`) : sert a relire l'espace juste apres sa creation.
const workspaceSelect = {
    id: true,
    uuid: true,
    slug: true,
    entity_name: true,
    code: true,
    claro_resource_node: {
        where: {
            parent_id: null,
            claro_resource_type: { is: { name: 'directory' } },
        },
        orderBy: { id: 'asc' },
    },
}

export class AttestationGenerationError extends Error {
    constructor(message, context = {}) {
        super(message)
        this.name = 'AttestationGenerationError'
        this.context = context
    }
}

const getDurationText = ({ days, hours }) =>
    [
        ...(days !== 0 ? [`${days} ${days < 2 ? 'jour' : 'jours'}`] : []),
        ...(hours !== 0 ? [`${hours} ${hours < 2 ? 'heure' : 'heures'}`] : []),
    ].join(' + ')

export async function generateAttestation(selectedTemplateUuid, req, params) {
    if (!selectedTemplateUuid) {
        return
    }

    const {
        courseDurationDays,
        courseDurationHours,
        user,
        courseName,
        sessionName,
        sessionDates,
        former22_course,
        tutors,
        currentInscription,
    } = params

    const logContext = {
        selectedTemplateUuid,
        inscriptionUuid: currentInscription.uuid,
        userUuid: user.uuid,
        userMail: user.mail,
        userFullName: `${user.first_name} ${user.last_name}`,
        sessionName,
    }
    // Chaque etape porte le temps ecoule depuis le debut et depuis l'etape precedente :
    // sans cela, un journal ne dit pas ou passe le temps d'une generation.
    const debut = Date.now()
    let precedent = debut

    const logStep = (step, details = {}) => {
        const maintenant = Date.now()
        const etape = {
            ...logContext,
            elapsedMs: maintenant - debut,
            stepMs: maintenant - precedent,
            ...details,
        }
        precedent = maintenant

        winstonLogger.http(`Attestation generation ${step}: ${JSON.stringify(etape)}`)
    }

    logStep('started')

    const attestation = await prisma.former22_attestation.findUnique({
        where: {
            uuid: selectedTemplateUuid,
        },
        select: {
            id: true,
            fileOriginalName: true,
            fileStoredName: true,
        },
    })

    if (!attestation) {
        throw new AttestationGenerationError("Le modèle d'attestation demandé est introuvable.", {
            selectedTemplateUuid,
            inscriptionUuid: currentInscription.uuid,
        })
    }

    const templatePath = path.resolve(attestationTemplateFilesDest, attestation.fileStoredName)

    logStep('template-loaded-from-db', {
        attestationId: attestation.id,
        fileOriginalName: attestation.fileOriginalName,
        fileStoredName: attestation.fileStoredName,
        templatePath,
    })

    if (!fs.existsSync(templatePath)) {
        throw new AttestationGenerationError("Le fichier du modèle d'attestation est introuvable sur le serveur.", {
            selectedTemplateUuid,
            inscriptionUuid: currentInscription.uuid,
            fileOriginalName: attestation.fileOriginalName,
            fileStoredName: attestation.fileStoredName,
            templatePath,
        })
    }

    const content = fs.readFileSync(templatePath, 'binary')
    logStep('template-file-read', {
        templateSize: content.length,
    })

    const zip = new PizZip(content)

    const doc = new Docxtemplater(zip, {
        delimiters: { start: '[', end: ']' },
        paragraphLoop: true,
        linebreaks: true,
    })

    const courseDurationText = getDurationText({ days: courseDurationDays, hours: courseDurationHours })
    const { sessionDates: sessionDatesText, sessionEndDate } = getAttestationDates(sessionDates)

    try {
        doc.render({
            PARTICIPANT_NOM: `${user.first_name} ${user.last_name}`,
            FORMATION_NOM: courseName,
            SESSION_DATE_FIN: sessionEndDate,
            SESSION_DURÉE: courseDurationText.length > 0 ? courseDurationText : 'non renseigné',
            SESSION_DATES: sessionDatesText,
            // Un cours jamais ouvert dans Former22 n'a pas de ligne `former22_course` : sans le `?.`,
            // la generation echouait sur `null.goals` avec un message generique (constate le 25.11.2026).
            OBJECTIFS: former22_course?.goals?.split('\n').map((goal) => ({ OBJECTIF: goal })) ?? '',
            FORMATEURS:
                tutors?.map(({ claro_user: { first_name, last_name } }) => `${first_name} ${last_name}`).join(', ') ??
                'Aucun formateur',
        })
    } catch (error) {
        throw new AttestationGenerationError("Le modèle d'attestation n'a pas pu être rempli.", {
            ...logContext,
            cause: error?.message,
        })
    }
    logStep('docx-rendered')

    const docxBuf = doc.getZip().generate({
        type: 'nodebuffer',
        // compression: DEFLATE adds a compression step.
        // For a 50MB output document, expect 500ms additional CPU time
        // compression: 'DEFLATE',
    })

    const ext = '.pdf'

    const pdfBuf = await convertDocxToPdf(docxBuf)
    logStep('pdf-converted', {
        pdfSize: pdfBuf.length,
    })

    const pdfFileName = `${attestation.fileStoredName}${ext}`

    const originalPdfName = `${attestation.fileOriginalName}${ext}`

    // Avant l'upload du PDF : en cas de refus, on ne laisse pas de fichier orphelin.
    // Les comptes crees par la personne elle-meme n'ont pas d'espace personnel (Claroline
    // `NO_PERSONAL_WORKSPACE`, depuis le 09.06.2026) : on le cree ici, a la demande.
    const {
        workspace,
        refuse: creationEspaceRefusee,
        conflitCode,
    } = await assurerEspacePersonnel({
        workspace: currentInscription.claro_user.claro_workspace_claro_user_workspace_idToclaro_workspace,
        userUuid: user.uuid,
        creerEspace: (userUuid) =>
            callApi({
                req,
                path: 'user/pws',
                method: 'post',
                params: { 'ids[]': userUuid },
            }),
        relireEspace: async () => {
            const relu = await prisma.claro_user.findUnique({
                where: { id: currentInscription.claro_user.id },
                select: { claro_workspace_claro_user_workspace_idToclaro_workspace: { select: workspaceSelect } },
            })

            return relu?.claro_workspace_claro_user_workspace_idToclaro_workspace
        },
        journaliser: logStep,
    })

    if (conflitCode) {
        throw new AttestationGenerationError(
            "L'utilisateur n'a pas d'espace personnel Claroline, et un espace portant son identifiant existe déjà " +
                'sans lui être rattaché. Il doit être réparé par le support avant de relancer la génération.',
            {
                selectedTemplateUuid,
                inscriptionUuid: currentInscription.uuid,
                userUuid: user.uuid,
            }
        )
    }

    if (creationEspaceRefusee) {
        throw new AttestationGenerationError(
            "L'utilisateur n'a pas d'espace personnel Claroline et vos droits ne permettent pas de le créer. " +
                "Un administrateur peut l'activer dans Claroline (Utilisateurs → Créer l'espace personnel), " +
                'puis relancer la génération.',
            {
                selectedTemplateUuid,
                inscriptionUuid: currentInscription.uuid,
                userUuid: user.uuid,
            }
        )
    }

    const formData = new FormData()
    const fileBinary = new File([pdfBuf], originalPdfName, {
        type: 'application/pdf',
    })
    formData.append('file', fileBinary, originalPdfName)
    formData.append('fileName', pdfFileName)
    formData.append('sourceType', 'uploadedfile')

    const uploadedFile = await callApi({
        req,
        path: 'public_file/upload',
        method: 'post',
        body: formData,
        isFormData: true,
    })

    if (!Array.isArray(uploadedFile) || !uploadedFile[0]?.size || !uploadedFile[0]?.url) {
        throw new AttestationGenerationError("L'upload du PDF dans Claroline a échoué.", {
            selectedTemplateUuid,
            inscriptionUuid: currentInscription.uuid,
        })
    }
    logStep('claroline-public-file-uploaded', {
        uploadedFileSize: uploadedFile[0].size,
        uploadedFileUrl: uploadedFile[0].url,
    })

    const personalNodes = workspace?.claro_resource_node

    const rootNode = resolvePersonalRootNode(personalNodes)

    logStep('personal-workspace-resolved', {
        workspaceId: workspace?.id,
        workspaceUuid: workspace?.uuid,
        rootResourceUuid: rootNode?.uuid,
        nodesInSelection: personalNodes?.length ?? 0,
    })

    if (!rootNode?.uuid) {
        throw new AttestationGenerationError("L'espace personnel Claroline de l'utilisateur est incomplet.", {
            selectedTemplateUuid,
            inscriptionUuid: currentInscription.uuid,
            userUuid: user.uuid,
        })
    }

    const resources = await callApi({
        req,
        path: `resource/${rootNode.uuid}`,
    })

    if (!Array.isArray(resources)) {
        throw new AttestationGenerationError('La lecture des ressources personnelles Claroline a échoué.', {
            selectedTemplateUuid,
            inscriptionUuid: currentInscription.uuid,
            rootResourceUuid: rootNode.uuid,
        })
    }
    logStep('personal-resources-loaded', {
        rootResourceUuid: rootNode.uuid,
        resourcesCount: resources.length,
        hasAttestationsFolder: findAttestationsFolder(resources) != null,
    })

    const createResource = async ({ uuid }) => {
        logStep('claroline-file-resource-create-started', {
            parentResourceUuid: uuid,
        })
        const createdResource = await callApi({
            req,
            path: `/resources/add/${uuid}`,
            method: 'post',
            body: {
                resource: {
                    file: uploadedFile[0],
                    size: uploadedFile[0].size,
                    hashName: uploadedFile[0].url,
                },
                resourceNode: {
                    autoId: 0,
                    id: uuidv4(),
                    name: sessionName,
                    meta: {
                        published: true,
                        active: true,
                        views: 0,
                        mimeType: 'application/pdf',
                        type: 'file',
                        creator: {
                            autoId: 2,
                            id: 'b344ea3b-d492-4f50-af7b-d17e752e50a7',
                            name: 'John Doe',
                            firstName: 'John',
                            lastName: 'Doe',
                            username: 'root',
                            picture: null,
                            thumbnail: null,
                            email: 'claroline@example.com',
                            administrativeCode: null,
                            phone: null,
                            meta: {
                                acceptedTerms: true,
                                lastActivity: '2022-08-31T08:31:34',
                                created: '2021-05-31T13:37:16',
                                description: null,
                                mailValidated: false,
                                mailNotified: false,
                                personalWorkspace: true,
                                locale: 'fr',
                            },
                            permissions: {
                                open: true,
                                contact: false,
                                edit: true,
                                administrate: true,
                                delete: true,
                            },
                            restrictions: {
                                locked: false,
                                disabled: false,
                                removed: false,
                                dates: [null, '2100-01-01T00:00:00'],
                            },
                            poster: null,
                        },
                    },
                    display: {
                        fullscreen: false,
                        showIcon: true,
                    },
                    restrictions: {
                        dates: [],
                        hidden: false,
                        code: null,
                        allowedIps: [],
                    },
                    notifications: {
                        enabled: false,
                    },
                    workspace: {
                        id: workspace?.uuid,
                        autoId: workspace?.id,
                        slug: workspace?.slug,
                        name: workspace?.entity_name,
                        code: workspace?.code,
                    },
                    rights: [
                        {
                            // id: 8783,
                            name: 'ROLE_USER',
                            translationKey: 'user',
                            permissions: {
                                open: false,
                                copy: false,
                                export: false,
                                delete: false,
                                edit: false,
                                administrate: false,
                                create: [],
                            },
                            workspace: null,
                        },
                        {
                            // id: 8784,
                            name: 'ROLE_ANONYMOUS',
                            translationKey: 'anonymous',
                            permissions: {
                                open: false,
                                copy: false,
                                export: false,
                                delete: false,
                                edit: false,
                                administrate: false,
                                create: [],
                            },
                            workspace: null,
                        },
                        {
                            // id: 8785,
                            name: `ROLE_WS_COLLABORATOR_${workspace?.uuid}`,
                            translationKey: 'collaborator',
                            permissions: {
                                open: true,
                                copy: false,
                                export: true,
                                delete: false,
                                edit: false,
                                administrate: false,
                                create: [],
                            },
                            workspace: {
                                id: workspace?.uuid,
                                name: workspace?.entity_name,
                                code: workspace?.code,
                            },
                        },
                        {
                            // id: 8786,
                            name: `ROLE_WS_MANAGER_${workspace?.uuid}`,
                            translationKey: 'manager',
                            permissions: {
                                open: true,
                                copy: true,
                                export: true,
                                delete: true,
                                edit: true,
                                administrate: true,
                                create: [
                                    'file',
                                    'directory',
                                    'text',
                                    'claroline_forum',
                                    'rss_feed',
                                    'claroline_announcement_aggregate',
                                    'claroline_scorm',
                                    'claroline_web_resource',
                                    'hevinci_url',
                                    'icap_blog',
                                    'icap_wiki',
                                    'innova_path',
                                    'ujm_exercise',
                                    'icap_lesson',
                                    'claroline_claco_form',
                                    'ujm_lti_resource',
                                    'icap_bibliography',
                                    'claroline_dropzone',
                                    'shortcut',
                                    'claro_slideshow',
                                    'claroline_big_blue_button',
                                ],
                            },
                            workspace: {
                                id: workspace?.uuid,
                                name: workspace?.entity_name,
                                code: workspace?.code,
                            },
                        },
                    ],
                },
            },
        })

        if (!createdResource?.resourceNode?.id) {
            throw new AttestationGenerationError("La création de la ressource d'attestation Claroline a échoué.", {
                selectedTemplateUuid,
                inscriptionUuid: currentInscription.uuid,
                parentResourceUuid: uuid,
            })
        }
        logStep('claroline-file-resource-created', {
            parentResourceUuid: uuid,
            resourceUuid: createdResource.resourceNode.id,
        })
    }

    // Ne laisse qu'une attestation active pour la session : la plus recente. Appele APRES le
    // depot : un echec ici laisse un doublon, jamais un participant sans attestation. C'est
    // pourquoi rien n'interrompt la generation.
    //
    // La base est relue apres le depot, et la regle (garder le plus grand `id`) ne depend pas
    // du moment de la lecture : deux regenerations simultanees gardent le meme PDF. La version
    // du 17.12.2026 retirait les PDF vus AVANT le depot, et chaque requete gardait le sien.
    // La recherche couvre tous les dossiers « Mes attestations » actifs de la racine : deux
    // premieres generations simultanees peuvent en creer deux.
    // docs/90-incidents/2026-12-16-attestation-regeneree-non-remplacee.md
    const garderLaPlusRecente = async () => {
        let enTrop

        try {
            const actives = await prisma.claro_resource_node.findMany({
                where: {
                    name: sessionName,
                    active: true,
                    claro_resource_node: {
                        is: { name: ATTESTATIONS_FOLDER_NAME, parent_id: rootNode.id, active: true },
                    },
                },
                select: { id: true, uuid: true },
            })

            enTrop = attestationsEnTrop(actives)
        } catch (error) {
            logStep('previous-attestations-read-failed', { message: error?.message })
            winstonLogger.error(
                `Attestation generation: previous attestations not read: ${JSON.stringify({
                    inscriptionUuid: currentInscription.uuid,
                    message: error?.message,
                })}`
            )
            return
        }

        if (enTrop.length === 0) {
            return
        }

        const uuids = enTrop.map(({ uuid }) => uuid)

        // Suppression douce, comme le bouton de Claroline : `active = 0`, recuperable.
        try {
            await callApi({
                req,
                path: '/resources/collection/delete',
                method: 'delete',
                params: [...uuids.map((uuid) => ['ids[]', uuid]), ['hard', 'false']],
            })
            logStep('previous-attestations-disabled', {
                previousResourceUuids: uuids,
            })
        } catch (error) {
            logStep('previous-attestations-disable-failed', {
                previousResourceUuids: uuids,
                message: error?.message,
            })
            winstonLogger.error(
                `Attestation generation: previous attestations not disabled: ${JSON.stringify({
                    inscriptionUuid: currentInscription.uuid,
                    previousResourceUuids: uuids,
                    message: error?.message,
                })}`
            )
        }
    }

    const foundAttestationsFolder = findAttestationsFolder(resources)

    if (foundAttestationsFolder != null) {
        logStep('attestations-folder-found', {
            attestationsFolderUuid: foundAttestationsFolder.id,
        })

        // Une regeneration REMPLACE l'attestation de la session : on depose la nouvelle, puis
        // `garderLaPlusRecente` retire les autres. Jusqu'au 17.12.2026, l'ancienne etait gardee
        // et la nouvelle jetee : corriger un modele puis regenerer ne changeait rien.
        await creerAvecRepriseSurConflit(() => createResource({ uuid: foundAttestationsFolder.id }), {
            journaliser: (tentative, erreur) =>
                logStep('slug-conflict-retry', { tentative, parent: 'folder', message: erreur.message }),
        })
    } else {
        logStep('attestations-folder-create-started', {
            rootResourceUuid: rootNode.uuid,
        })
        const creerDossierAttestations = () =>
            callApi({
                req,
                path: `/resources/add/${rootNode.uuid}`,
                method: 'post',
                body: {
                    resource: null,
                    resourceNode: {
                        autoId: 0,
                        id: uuidv4(),
                        name: ATTESTATIONS_FOLDER_NAME,
                        meta: {
                            published: true,
                            active: true,
                            views: 0,
                            mimeType: 'custom/directory',
                            type: 'directory',
                            creator: {
                                autoId: 2,
                                id: 'b344ea3b-d492-4f50-af7b-d17e752e50a7',
                                name: 'John Doe',
                                firstName: 'John',
                                lastName: 'Doe',
                                username: 'root',
                                picture: null,
                                thumbnail: null,
                                email: 'claroline@example.com',
                                administrativeCode: null,
                                phone: null,
                                meta: {
                                    acceptedTerms: true,
                                    lastActivity: '2022-08-31T11:04:37',
                                    created: '2021-05-31T13:37:16',
                                    description: null,
                                    mailValidated: false,
                                    mailNotified: false,
                                    personalWorkspace: true,
                                    locale: 'fr',
                                },
                                permissions: {
                                    open: true,
                                    contact: false,
                                    edit: true,
                                    administrate: true,
                                    delete: true,
                                },
                                restrictions: {
                                    locked: false,
                                    disabled: false,
                                    removed: false,
                                    dates: [null, '2100-01-01T00:00:00'],
                                },
                                poster: null,
                            },
                        },
                        display: {
                            fullscreen: false,
                            showIcon: true,
                        },
                        restrictions: {
                            dates: [],
                            hidden: false,
                            code: null,
                            allowedIps: [],
                        },
                        notifications: {
                            enabled: false,
                        },
                        workspace: {
                            id: workspace?.uuid,
                            autoId: workspace?.id,
                            slug: workspace?.slug,
                            name: workspace?.entity_name,
                            code: workspace?.code,
                        },
                        rights: [
                            {
                                // id: 6161,
                                name: 'ROLE_USER',
                                translationKey: 'user',
                                permissions: {
                                    open: false,
                                    copy: false,
                                    export: false,
                                    delete: false,
                                    edit: false,
                                    administrate: false,
                                    create: [],
                                },
                                workspace: null,
                            },
                            {
                                // id: 6160,
                                name: 'ROLE_ANONYMOUS',
                                translationKey: 'anonymous',
                                permissions: {
                                    open: false,
                                    copy: false,
                                    export: false,
                                    delete: false,
                                    edit: false,
                                    administrate: false,
                                    create: [],
                                },
                                workspace: null,
                            },
                            {
                                // id: 6159,
                                name: `ROLE_WS_COLLABORATOR_${workspace?.uuid}`,
                                translationKey: 'collaborator',
                                permissions: {
                                    open: true,
                                    copy: false,
                                    export: true,
                                    delete: false,
                                    edit: false,
                                    administrate: false,
                                    create: [],
                                },
                                workspace: {
                                    id: workspace?.uuid,
                                    name: workspace?.entity_name,
                                    code: workspace?.code,
                                },
                            },
                            {
                                // id: 8545,
                                name: `ROLE_WS_MANAGER_${workspace?.uuid}`,
                                translationKey: 'manager',
                                permissions: {
                                    open: true,
                                    copy: true,
                                    export: true,
                                    delete: true,
                                    edit: true,
                                    administrate: true,
                                    create: [
                                        'file',
                                        'directory',
                                        'text',
                                        'claroline_forum',
                                        'rss_feed',
                                        'claroline_announcement_aggregate',
                                        'claroline_scorm',
                                        'claroline_web_resource',
                                        'hevinci_url',
                                        'icap_blog',
                                        'icap_wiki',
                                        'innova_path',
                                        'ujm_exercise',
                                        'icap_lesson',
                                        'claroline_claco_form',
                                        'ujm_lti_resource',
                                        'icap_bibliography',
                                        'claroline_dropzone',
                                        'shortcut',
                                        'claro_slideshow',
                                        'claroline_big_blue_button',
                                    ],
                                },
                                workspace: {
                                    id: workspace?.uuid,
                                    name: workspace?.entity_name,
                                    code: workspace?.code,
                                },
                            },
                        ],
                    },
                },
            })

        const newAttestationsFolder = await creerAvecRepriseSurConflit(creerDossierAttestations, {
            journaliser: (tentative, erreur) =>
                logStep('slug-conflict-retry', { tentative, parent: 'root', message: erreur.message }),
        })

        if (!newAttestationsFolder?.resourceNode?.id) {
            throw new AttestationGenerationError('La création du dossier Mes attestations dans Claroline a échoué.', {
                selectedTemplateUuid,
                inscriptionUuid: currentInscription.uuid,
                rootResourceUuid: rootNode.uuid,
            })
        }
        logStep('attestations-folder-created', {
            attestationsFolderUuid: newAttestationsFolder.resourceNode.id,
        })

        await creerAvecRepriseSurConflit(() => createResource({ uuid: newAttestationsFolder.resourceNode.id }), {
            journaliser: (tentative, erreur) =>
                logStep('slug-conflict-retry', { tentative, parent: 'new-folder', message: erreur.message }),
        })
    }

    await garderLaPlusRecente()

    await prisma.former22_inscription.upsert({
        where: {
            inscriptionId: currentInscription.uuid,
        },
        update: {
            attestationId: attestation.id,
        },
        create: {
            inscriptionId: currentInscription.uuid,
            attestationId: attestation.id,
        },
    })
    logStep('completed', {
        attestationId: attestation.id,
    })
}
