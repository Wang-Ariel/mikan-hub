#!/usr/bin/env python3
"""Pure-file Pingvin Share patch transformer (Docker-free).

Applies exact-once anchor patches to Pingvin Share 1.13.0 files in `--input-dir`
and writes patched files to `--output-dir` (or patches in place when omitted).
Used inside `patches/pingvin/Dockerfile.pingvin` at container build time and by
unit/contract tests on isolated fixture trees.

Fails loudly if any anchor does not match exactly once or (with --verify-hashes)
if an upstream file SHA-256 diverges from the pinned Pingvin Share 1.13.0 baseline.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

BACKEND = "/opt/app/backend/dist/src"
FRONTEND = "/opt/app/frontend"
APP_CHUNK = ".next/static/chunks/pages/_app-41b902b6b6779951.js"
APP_CHUNK_NEW = ".next/static/chunks/pages/_app-41b902b6b6779951-av1.js"
AVATAR_PROPS = 'size:28,radius:"xl",src:e?"/api/avatars/me?u="+e.id:void 0,alt:e&&e.username'

SW_IMG_PRECACHE = '{url:"/img/favicon.ico",revision:"f4980f7d5877b7b17c58d9f8d8a515c8"},{url:"/img/icons/icon-128x128.png",revision:"30a64b44c5bf5df85c4dd5cb11abbe71"},{url:"/img/icons/icon-144x144.png",revision:"3abccd99f600b92fa1c8d4258451b921"},{url:"/img/icons/icon-152x152.png",revision:"9380081cfd6ed7b56cb44e593538c9ef"},{url:"/img/icons/icon-192x192.png",revision:"6b76fdbe9b5b9df6cbe4cf16df6063d3"},{url:"/img/icons/icon-384x384.png",revision:"4a40ee9ca935c559a34bf2ddbebda735"},{url:"/img/icons/icon-48x48.png",revision:"46d38169ffde2c8eb643d1e28afc0500"},{url:"/img/icons/icon-512x512.png",revision:"77e7325c0688b868c2e1d1b06bdbe93a"},{url:"/img/icons/icon-72x72.png",revision:"2a5561aaaf80354ddc064bad521e836f"},{url:"/img/icons/icon-96x96.png",revision:"cda182ca60b6991d9b3a4386a6dae5b9"},{url:"/img/logo.png",revision:"fe417da4eca8d05c2504bb3b0013e860"},'

# Verified LF SHA-256 digests from stonith404/pingvin-share@sha256:6bf2bcd3043ee68cb61264f0857511ccf7f212fdb984382b7f2d491635184ad6 (v1.13.0)
EXPECTED_UPSTREAM_SHA256 = {
    f"{BACKEND}/main.js": "c522dfb3c673c6fd3c197aaeea3b12654777ea14cc5979705ad76adc47edf059",
    f"{BACKEND}/config/config.service.js": "2ac6ea7dac855c874507d428d58f357a7e0df24421c3ee7e9524e4c96e3e54ee",
    f"{BACKEND}/oauth/oauth.controller.js": "b8384b0bdbab97e80e1d82550d7717b5579178b80a050d3fd6bef7c8b54411ee",
    f"{BACKEND}/oauth/guard/oauth.guard.js": "78d229d39df95f767cf9fc130054a3d427199e0ffe9222da227182bff435dc13",
    f"{BACKEND}/oauth/filter/oauthException.filter.js": "dba2234722a214749f2cfe3fcf08ad9d8ccb50465d200a6e27ccc720e08eb3d7",
    f"{BACKEND}/oauth/provider/genericOidc.provider.js": "34de5f516a5f37d78a9515c3e09443b03b1ebd22e8ee7cc16ef4e4d5e2eb9167",
    f"{BACKEND}/share/share.controller.js": "235ed3f3c74d20cd06f6297be8abccb5297a81e0fb6a3cd76e5c47ff59fc7afa",
    f"{BACKEND}/share/share.service.js": "d56eec48d09beb2e3cc2e150c7136abb1d67c56384ea98fba061d302a014b649",
    f"{FRONTEND}/.next/build-manifest.json": "24694f8fbbdfa13fc1ba2ae6db06bbbf1c8a1151537d379ea4c4a9dbcd9346cf",
    f"{FRONTEND}/.next/server/middleware-build-manifest.js": "492f48b85106d047c874c03e95db35d4f70d3c7ebf6ac190da26d629d551d723",
    f"{FRONTEND}/.next/server/chunks/893.js": "8fa63ecce2d89677d8d396f26aaddea590d57fe3270f442678daea0ebc403fd7",
    f"{FRONTEND}/{APP_CHUNK}": "041dfe9561229e5998da69ad5ffe96cd91d3e429a3a0e4b7ab55800690de823f",
    f"{FRONTEND}/public/manifest.json": "c08e9cdc564d1663528d818eb5b4f6bd5fc9c6506ea4c55bd6cc329230825f2d",
    f"{FRONTEND}/public/sw.js": "5b9c86f272e5ad91cc80cb88e632661fa2c9126998804ac5ddbb47d15b7e2bf4",
}

EXTRA_FILES = [
    ("avatars.js", f"{BACKEND}/avatars.js"),
    ("brand.js", f"{BACKEND}/brand.js"),
    ("oauthState.js", f"{BACKEND}/oauthState.js"),
    ("uploadAttempt.js", f"{BACKEND}/uploadAttempt.js"),
]


DEFAULT_APP_NAME = "Mikan Hub"
# Historical brand names (incl. the pre-rename "Orange Hub" from an old .env) are not custom names.
LEGACY_APP_NAMES = {"family hub", "family file relay", "pingvin share", "orange hub"}


def resolve_app_name(app_name) -> str:
    raw = (app_name or "").strip()
    return DEFAULT_APP_NAME if not raw or raw.lower() in LEGACY_APP_NAMES else raw


def build_patches(app_name: str):
    safe_name = resolve_app_name(app_name)
    name_json = json.dumps(safe_name)
    return [
        (f"{BACKEND}/main.js", f"{BACKEND}/main.js", [
            ("    app.use(cookieParser());\n",
             "    app.use(cookieParser());\n    require(\"./avatars\").mount(app, config);\n"),
        ]),
        (f"{BACKEND}/oauth/provider/genericOidc.provider.js", f"{BACKEND}/oauth/provider/genericOidc.provider.js", [
            ("                redirect_uri: this.getRedirectUri(),\n"
             "                state,\n"
             "                nonce,\n"
             "            }).toString());\n",
             "                redirect_uri: this.getRedirectUri(),\n"
             "                state,\n"
             "                nonce,\n"
             "                prompt: \"select_account\",\n"
             "            }).toString());\n"),
            ("            idToken: `${this.name}:${token.idToken}`,\n",
             "            idToken: `${this.name}:${token.idToken}`,\n"
             "            avatarHint: require(\"../../avatars\").hint(this.name, idTokenData),\n"),
        ]),
        # Hardened OAuth state: one httpOnly/secure/10-min cookie per issued state (no single-slot
        # overwrite on double starts), exact match + immediate consumption in OAuthGuard, and a
        # rejected state returns to the Mikan Hub home instead of Pingvin's /error page.
        (f"{BACKEND}/oauth/oauth.controller.js", f"{BACKEND}/oauth/oauth.controller.js", [
            ("        response.cookie(`oauth_${provider}_state`, state, { sameSite: \"lax\" });\n",
             "        require(\"../oauthState\").issue(response, provider, state, Boolean(this.config.get(\"general.secureCookies\")));\n"),
            ("                this.authService.addTokensToResponse(response, token.refreshToken, token.accessToken);\n"
             "                response.redirect(this.config.get(\"general.appUrl\"));\n",
             "                this.authService.addTokensToResponse(response, token.refreshToken, token.accessToken);\n"
             "                response.redirect(await require(\"../avatars\").afterLogin(this.oauthService.prisma, user, this.config.get(\"general.appUrl\")));\n"),
        ]),
        (f"{BACKEND}/oauth/guard/oauth.guard.js", f"{BACKEND}/oauth/guard/oauth.guard.js", [
            ("        return request.query.state === request.cookies[`oauth_${provider}_state`];\n",
             "        return require(\"../../oauthState\").verifyAndConsume(request, context.switchToHttp().getResponse(), provider);\n"),
        ]),
        (f"{BACKEND}/oauth/filter/oauthException.filter.js", f"{BACKEND}/oauth/filter/oauthException.filter.js", [
            ("        const key = this.errorKeys[request.query.error] || \"default\";\n",
             "        const stateRedirect = require(\"../../oauthState\").stateFailureRedirect(exception, request, this.config.get(\"general.appUrl\"));\n"
             "        if (stateRedirect) {\n"
             "            response.set(\"Cache-Control\", \"no-store\");\n"
             "            return response.redirect(stateRedirect);\n"
             "        }\n"
             "        const key = this.errorKeys[request.query.error] || \"default\";\n",
             # The anchor line survives this patch: skip when already applied, so a second
             # (unhashed) run never adds a duplicate `const stateRedirect`.
             "const stateRedirect = require(\"../../oauthState\").stateFailureRedirect("),
        ]),
        # Unified canonical brand resolution across Pingvin edit page, /api/configs, and email sender/templates.
        (f"{BACKEND}/config/config.service.js", f"{BACKEND}/config/config.service.js", [
            ("        const value = configVariable.value ?? configVariable.defaultValue;\n",
             "        const value = require(\"../brand\").resolveConfigValue(key, configVariable.value ?? configVariable.defaultValue);\n"),
            ("                key: `${variable.category}.${variable.name}`,\n"
             "                value: variable.value ?? variable.defaultValue,\n"
             "                allowEdit: this.isEditAllowed(),\n",
             "                key: `${variable.category}.${variable.name}`,\n"
             "                value: require(\"../brand\").resolveConfigValue(`${variable.category}.${variable.name}`, variable.value ?? variable.defaultValue),\n"
             "                allowEdit: this.isEditAllowed(),\n"),
            ("                key: `${variable.category}.${variable.name}`,\n"
             "                value: variable.value ?? variable.defaultValue,\n"
             "            };\n",
             "                key: `${variable.category}.${variable.name}`,\n"
             "                value: require(\"../brand\").resolveConfigValue(`${variable.category}.${variable.name}`, variable.value ?? variable.defaultValue),\n"
             "            };\n"),
        ]),
        # P0-03: Persist immutable X-Upload-Attempt-Id on Share creation & enforce atomic verified identity on auto-reclaim deletion.
        (f"{BACKEND}/share/share.controller.js", f"{BACKEND}/share/share.controller.js", [
            ("    async create(body, request, user) {\n"
             "        const { reverse_share_token } = request.cookies;\n"
             "        return new share_dto_1.ShareDTO().from(await this.shareService.create(body, user, reverse_share_token));\n"
             "    }\n",
             "    async create(body, request, user) {\n"
             "        const { reverse_share_token } = request.cookies;\n"
             "        const uploadAttemptId = request.headers && request.headers[\"x-upload-attempt-id\"];\n"
             "        return new share_dto_1.ShareDTO().from(await this.shareService.create(body, user, reverse_share_token, uploadAttemptId));\n"
             "    }\n"),
            ("    async remove(id, user) {\n"
             "        const isDeleterAdmin = user?.isAdmin === true;\n"
             "        await this.shareService.remove(id, isDeleterAdmin);\n"
             "    }\n",
             "    async remove(id, user, request) {\n"
             "        const isDeleterAdmin = user?.isAdmin === true;\n"
             "        const reclaimOptions = require(\"../uploadAttempt\").parseReclaimOptions(request && request.headers, user);\n"
             "        return await this.shareService.remove(id, isDeleterAdmin, reclaimOptions);\n"
             "    }\n"),
            ("    __param(0, (0, common_1.Param)(\"id\")),\n"
             "    __param(1, (0, getUser_decorator_1.GetUser)()),\n"
             "    __metadata(\"design:type\", Function),\n"
             "    __metadata(\"design:paramtypes\", [String, Object]),\n"
             "    __metadata(\"design:returntype\", Promise)\n"
             "], ShareController.prototype, \"remove\", null);\n",
             "    __param(0, (0, common_1.Param)(\"id\")),\n"
             "    __param(1, (0, getUser_decorator_1.GetUser)()),\n"
             "    __param(2, (0, common_1.Req)()),\n"
             "    __metadata(\"design:type\", Function),\n"
             "    __metadata(\"design:paramtypes\", [String, Object, Object]),\n"
             "    __metadata(\"design:returntype\", Promise)\n"
             "], ShareController.prototype, \"remove\", null);\n"),
        ]),
        (f"{BACKEND}/share/share.service.js", f"{BACKEND}/share/share.service.js", [
            ("    async create(share, user, reverseShareToken) {\n",
             "    async create(share, user, reverseShareToken, uploadAttemptId) {\n"
             "        return await require(\"../uploadAttempt\").withShareOpLock(share && share.id, async () => {\n"),
            ("        fs.mkdirSync(`${constants_1.SHARE_DIRECTORY}/${share.id}`, {\n"
             "            recursive: true,\n"
             "        });\n",
             ""),
            ("        if (reverseShare) {\n"
             "            await this.prisma.reverseShare.update({\n",
             "        const uploadAttempt = require(\"../uploadAttempt\");\n"
             "        try {\n"
             "            uploadAttempt.prepareShareDirOnCreate(constants_1.SHARE_DIRECTORY, shareTuple.id);\n"
             "        }\n"
             "        catch (err) {\n"
             "            try {\n"
             "                await this.prisma.share.deleteMany({\n"
             "                    where: {\n"
             "                        id: shareTuple.id,\n"
             "                        createdAt: shareTuple.createdAt,\n"
             "                        creatorId: shareTuple.creatorId,\n"
             "                    },\n"
             "                });\n"
             "            }\n"
             "            catch {}\n"
             "            throw new common_1.ConflictException(`Share directory quarantine failed: ${err && err.message ? err.message : \"unknown_error\"}`);\n"
             "        }\n"
             "        uploadAttempt.prepareShareAttemptOnCreate(constants_1.SHARE_DIRECTORY, shareTuple, uploadAttemptId);\n"
             "        if (reverseShare) {\n"
             "            await this.prisma.reverseShare.update({\n"),
            ("        return shareTuple;\n"
             "    }\n"
             "    async createZip(shareId) {\n",
             "        return shareTuple;\n"
             "        });\n"
             "    }\n"
             "    async createZip(shareId) {\n"),
            ("    async remove(shareId, isDeleterAdmin = false) {\n"
             "        const share = await this.prisma.share.findUnique({\n"
             "            where: { id: shareId },\n"
             "        });\n"
             "        if (!share)\n"
             "            throw new common_1.NotFoundException(\"Share not found\");\n"
             "        if (!share.creatorId && !isDeleterAdmin)\n"
             "            throw new common_1.ForbiddenException(\"Anonymous shares can't be deleted\");\n"
             "        await this.fileService.deleteAllFiles(shareId);\n"
             "        await this.prisma.share.delete({ where: { id: shareId } });\n"
             "    }\n",
             "    async remove(shareId, isDeleterAdmin = false, reclaimOptions = null) {\n"
             "        const uploadAttempt = require(\"../uploadAttempt\");\n"
             "        return await uploadAttempt.withShareOpLock(shareId, async () => {\n"
             "            if (reclaimOptions && reclaimOptions.isReclaim) {\n"
             "                if (!reclaimOptions.valid)\n"
             "                    throw new common_1.ConflictException(\"Invalid reclaim identity\");\n"
             "                const journalCheck = uploadAttempt.inspectReclaimJournal(constants_1.SHARE_DIRECTORY, shareId, reclaimOptions);\n"
             "                if (journalCheck.status === \"read_error\")\n"
             "                    throw new common_1.InternalServerErrorException(`Share reclaim journal read failed: ${journalCheck.reason}`);\n"
             "                if (journalCheck.status === \"corrupt\")\n"
             "                    throw new common_1.ConflictException(`Share reclaim identity mismatch: ${journalCheck.reason}`);\n"
             "                if (journalCheck.status === \"found\") {\n"
             "                    const existingJournal = journalCheck.journal;\n"
             "                    if (existingJournal.stage === \"pending_delete\") {\n"
             "                        const liveShare = await this.prisma.share.findUnique({ where: { id: shareId } });\n"
             "                        if (liveShare) {\n"
             "                            const verifiedPending = uploadAttempt.verifyShareReclaimMatch(constants_1.SHARE_DIRECTORY, liveShare, reclaimOptions);\n"
             "                            if (verifiedPending.isReadError)\n"
             "                                throw new common_1.InternalServerErrorException(`Share reclaim marker read failed: ${verifiedPending.reason}`);\n"
             "                            if (verifiedPending.ok) {\n"
             "                                const delPending = await this.prisma.share.deleteMany({\n"
             "                                    where: {\n"
             "                                        id: shareId,\n"
             "                                        createdAt: liveShare.createdAt,\n"
             "                                        creatorId: liveShare.creatorId,\n"
             "                                    },\n"
             "                                });\n"
             "                                if (!delPending || delPending.count !== 1)\n"
             "                                    throw new common_1.ConflictException(\"Share reclaim identity mismatch: concurrent_replace\");\n"
             "                                const dbDelStage = uploadAttempt.markReclaimDbDeleted(constants_1.SHARE_DIRECTORY, existingJournal);\n"
             "                                const qRes = uploadAttempt.quarantineReclaimShareDir(constants_1.SHARE_DIRECTORY, dbDelStage, reclaimOptions, false);\n"
             "                                if (!qRes.ok)\n"
             "                                    throw new common_1.ConflictException(`Share reclaim identity mismatch: ${qRes.reason}`);\n"
             "                                await this.fileService.deleteAllFiles(qRes.stage.quarantineRelId);\n"
             "                                uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, qRes.stage);\n"
             "                                return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                            }\n"
             "                            const resumedOther = uploadAttempt.resumeReclaimQuarantine(constants_1.SHARE_DIRECTORY, existingJournal, reclaimOptions, true);\n"
             "                            if (!resumedOther.ok)\n"
             "                                throw new common_1.ConflictException(`Share reclaim identity mismatch: ${resumedOther.reason}`);\n"
             "                            await this.fileService.deleteAllFiles(resumedOther.stage.quarantineRelId);\n"
             "                            uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, resumedOther.stage);\n"
             "                            return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                        }\n"
             "                        const resumedPending = uploadAttempt.resumeReclaimQuarantine(constants_1.SHARE_DIRECTORY, existingJournal, reclaimOptions, false);\n"
             "                        if (!resumedPending.ok)\n"
             "                            throw new common_1.ConflictException(`Share reclaim identity mismatch: ${resumedPending.reason}`);\n"
             "                        await this.fileService.deleteAllFiles(resumedPending.stage.quarantineRelId);\n"
             "                        uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, resumedPending.stage);\n"
             "                        return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                    }\n"
             "                    const liveShare = existingJournal.stage === \"db_deleted\"\n"
             "                        ? await this.prisma.share.findUnique({ where: { id: shareId } })\n"
             "                        : null;\n"
             "                    const resumed = uploadAttempt.resumeReclaimQuarantine(constants_1.SHARE_DIRECTORY, existingJournal, reclaimOptions, Boolean(liveShare));\n"
             "                    if (!resumed.ok)\n"
             "                        throw new common_1.ConflictException(`Share reclaim identity mismatch: ${resumed.reason}`);\n"
             "                    await this.fileService.deleteAllFiles(resumed.stage.quarantineRelId);\n"
             "                    uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, resumed.stage);\n"
             "                    return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                }\n"
             "                const share = await this.prisma.share.findUnique({\n"
             "                    where: { id: shareId },\n"
             "                });\n"
             "                if (!share) {\n"
             "                    const dirCheck = uploadAttempt.inspectShareAttemptDir(constants_1.SHARE_DIRECTORY, shareId, reclaimOptions);\n"
             "                    if (dirCheck.status === \"read_error\")\n"
             "                        throw new common_1.InternalServerErrorException(`Share directory inspection failed: ${dirCheck.reason}`);\n"
             "                    if (dirCheck.status === \"matched\") {\n"
             "                        const orphanStage = uploadAttempt.beginReclaimCleanup(constants_1.SHARE_DIRECTORY, dirCheck.marker, reclaimOptions);\n"
             "                        await this.fileService.deleteAllFiles(orphanStage.quarantineRelId);\n"
             "                        uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, orphanStage);\n"
             "                        return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                    }\n"
             "                    if (dirCheck.status === \"absent\")\n"
             "                        return { ok: true, reclaimStatus: \"confirmed_absent\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "                    throw new common_1.ConflictException(`Share reclaim identity mismatch: ${dirCheck.reason}`);\n"
             "                }\n"
             "                if (!share.creatorId && !isDeleterAdmin)\n"
             "                    throw new common_1.ForbiddenException(\"Anonymous shares can't be deleted\");\n"
             "                const verified = uploadAttempt.verifyShareReclaimMatch(constants_1.SHARE_DIRECTORY, share, reclaimOptions);\n"
             "                if (verified.isReadError)\n"
             "                    throw new common_1.InternalServerErrorException(`Share reclaim marker read failed: ${verified.reason}`);\n"
             "                if (!verified.ok)\n"
             "                    throw new common_1.ConflictException(`Share reclaim identity mismatch: ${verified.reason}`);\n"
             "                const intentStage = uploadAttempt.writeReclaimIntent(constants_1.SHARE_DIRECTORY, share, reclaimOptions);\n"
             "                const delRes = await this.prisma.share.deleteMany({\n"
             "                    where: {\n"
             "                        id: shareId,\n"
             "                        createdAt: share.createdAt,\n"
             "                        creatorId: share.creatorId,\n"
             "                    },\n"
             "                });\n"
             "                if (!delRes || delRes.count !== 1)\n"
             "                    throw new common_1.ConflictException(\"Share reclaim identity mismatch: concurrent_replace\");\n"
             "                const dbDeletedStage = uploadAttempt.markReclaimDbDeleted(constants_1.SHARE_DIRECTORY, intentStage);\n"
             "                const quarantined = uploadAttempt.quarantineReclaimShareDir(constants_1.SHARE_DIRECTORY, dbDeletedStage, reclaimOptions, false);\n"
             "                if (!quarantined.ok)\n"
             "                    throw new common_1.ConflictException(`Share reclaim identity mismatch: ${quarantined.reason}`);\n"
             "                await this.fileService.deleteAllFiles(quarantined.stage.quarantineRelId);\n"
             "                uploadAttempt.finishReclaimCleanup(constants_1.SHARE_DIRECTORY, quarantined.stage);\n"
             "                return { ok: true, reclaimStatus: \"reclaimed\", shareId, attemptId: reclaimOptions.attemptId, createdAt: reclaimOptions.createdAt };\n"
             "            }\n"
             "            const share = await this.prisma.share.findUnique({\n"
             "                where: { id: shareId },\n"
             "            });\n"
             "            if (!share)\n"
             "                throw new common_1.NotFoundException(\"Share not found\");\n"
             "            if (!share.creatorId && !isDeleterAdmin)\n"
             "                throw new common_1.ForbiddenException(\"Anonymous shares can't be deleted\");\n"
             "            await this.fileService.deleteAllFiles(shareId);\n"
             "            await this.prisma.share.delete({ where: { id: shareId } });\n"
             "        });\n"
             "    }\n"),
        ]),
        # Header avatar: client bundle (renamed so cached immutable copies are not reused).
        (f"{FRONTEND}/{APP_CHUNK}", f"{FRONTEND}/{APP_CHUNK_NEW}", [
            ("(0,c.jsx)(ru,{size:28})", "(0,c.jsx)(ru,{" + AVATAR_PROPS + "})"),
        ]),
        (f"{FRONTEND}/.next/server/chunks/893.js", f"{FRONTEND}/.next/server/chunks/893.js", [
            ("n.jsx(t.Avatar,{size:28})", "n.jsx(t.Avatar,{" + AVATAR_PROPS + "})"),
        ]),
        (f"{FRONTEND}/.next/build-manifest.json", f"{FRONTEND}/.next/build-manifest.json", [
            (os.path.basename(APP_CHUNK), os.path.basename(APP_CHUNK_NEW)),
        ]),
        (f"{FRONTEND}/.next/server/middleware-build-manifest.js", f"{FRONTEND}/.next/server/middleware-build-manifest.js", [
            (os.path.basename(APP_CHUNK), os.path.basename(APP_CHUNK_NEW)),
        ]),
        (f"{FRONTEND}/public/sw.js", f"{FRONTEND}/public/sw.js", [
            (os.path.basename(APP_CHUNK), os.path.basename(APP_CHUNK_NEW)),
            # Drop /img/* (logo, favicon, PWA icons) from precache so custom Mikan Hub icons
            # are not shadowed by the cached upstream penguin.
            (SW_IMG_PRECACHE, ""),
        ]),
        # PWA install name: match the canonical site name.
        (f"{FRONTEND}/public/manifest.json", f"{FRONTEND}/public/manifest.json", [
            ('"name": "Pingvin Share",', f'"name": {name_json},\n  "short_name": {name_json},'),
        ]),
    ]


def resolve_under(root: str, container_path: str) -> str:
    rel = container_path.lstrip("/")
    return os.path.join(root, *rel.split("/"))


def apply_tree(
    input_dir: str,
    output_dir: str,
    app_name: str = "Mikan Hub",
    verify_hashes: bool = False,
    copy_extras: bool = False,
    only=None,
):
    patches = build_patches(app_name)
    only_set = set(only) if only else None
    applied = []
    for src, dst, edits in patches:
        if only_set is not None and src not in only_set and dst not in only_set:
            continue
        src_path = resolve_under(input_dir, src)
        if not os.path.isfile(src_path):
            raise FileNotFoundError(f"Missing upstream file for Pingvin patch: {src_path}")
        raw_bytes = open(src_path, "rb").read()
        if verify_hashes:
            expected = EXPECTED_UPSTREAM_SHA256.get(src)
            actual = hashlib.sha256(raw_bytes).hexdigest()
            if not expected or actual != expected:
                raise RuntimeError(
                    f"Upstream SHA-256 mismatch for {src}: expected {expected}, got {actual}"
                )
        text = raw_bytes.decode("utf-8")
        # Normalize CRLF only for matching if running on Windows fixture files, keeping LF output.
        if "\r\n" in text:
            text = text.replace("\r\n", "\n")
        for edit in edits:
            old, new = edit[0], edit[1]
            # Optional third element: marker of an already applied edit -> skip it (idempotent).
            if len(edit) > 2 and edit[2] in text:
                continue
            count = text.count(old)
            if count != 1:
                raise RuntimeError(f"anchor matched {count}x in {src}: {old[:60]!r}")
            text = text.replace(old, new)
        dst_path = resolve_under(output_dir, dst)
        os.makedirs(os.path.dirname(dst_path), exist_ok=True)
        with open(dst_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        applied.append(dst)

    if copy_extras:
        for name, dst in EXTRA_FILES:
            if only_set is not None and dst not in only_set:
                continue
            dst_path = resolve_under(output_dir, dst)
            os.makedirs(os.path.dirname(dst_path), exist_ok=True)
            shutil.copyfile(os.path.join(HERE, name), dst_path)
            applied.append(dst)

    return applied


def main(argv=None):
    parser = argparse.ArgumentParser(description="Apply Mikan Hub patches to Pingvin Share files (pure-file, Docker-free).")
    parser.add_argument("--input-dir", required=True, help="Root directory containing upstream /opt/app/... files (use / inside Docker).")
    parser.add_argument("--output-dir", default=None, help="Target root directory for patched files (defaults to --input-dir for in-place patching).")
    parser.add_argument("--app-name", default=os.environ.get("APP_NAME", "Mikan Hub"), help="Canonical brand name for manifest.json.")
    parser.add_argument("--verify-hashes", action="store_true", help="Verify exact SHA-256 digests against pinned Pingvin Share 1.13.0 files.")
    parser.add_argument("--copy-extras", action="store_true", help="Copy avatars.js, brand.js, oauthState.js, and uploadAttempt.js into output backend dir.")
    parser.add_argument("--only", default="", help="Optional comma-separated subset of container paths to patch (for isolated tests).")
    args = parser.parse_args(argv)

    output_dir = args.output_dir or args.input_dir
    only = [x.strip() for x in args.only.split(",") if x.strip()] if args.only else None
    try:
        applied = apply_tree(
            input_dir=args.input_dir,
            output_dir=output_dir,
            app_name=args.app_name,
            verify_hashes=args.verify_hashes,
            copy_extras=args.copy_extras,
            only=only,
        )
    except Exception as exc:
        sys.exit(f"[pingvin-patch] FAILED: {exc}")
    print(f"[pingvin-patch] Applied {len(applied)} patched file(s) -> {output_dir}")


if __name__ == "__main__":
    main()
