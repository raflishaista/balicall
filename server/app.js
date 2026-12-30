import { SUMMARY_VERSION, summaryTranscriptDigest } from './summaryGrounding.js';
import { SEA_LIVE_MODEL, seaLiveCapabilities, seaSessionDiarized } from './seaLiveConfig.js';
import express from 'express';
import { attachAuth, isOriginAllowed } from './auth.js';
import { attachAdminApi } from './adminApi.js';
import { PgAdminStore } from './adminStore.js';
import cors from 'cors';
import multer from 'multer';
import PDFDocument from 'pdfkit';
import { existsSync, statSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, basename, dirname, extname, relative, isAbsolute } from 'node:path';
import { randomUUID, randomBytes, createHmac, createHash } from 'node:crypto';
import { AccessToken, TokenVerifier, RoomServiceClient, WebhookReceiver, EgressClient } from 'livekit-server-sdk';
import { MeetingStore } from './meetingStore.js';
import { canReadSummary, inPersonalScope } from './summaryAccess.js';
import { createAttendanceFinalizer } from './attendanceFinalizer.js';
import { createRoomCodeLimit } from './roomCodeLimit.js';
import { createGuestAccess } from './guestAccess.js';
import { WorkspaceStore } from './workspaceStore.js';
import { attachWorkspaceApi } from './workspaceApi.js';
import { createNotifications } from './notifications.js';
import { effectiveLlm, ServiceError, summarize, transcribeAudio, batchDiarizeAudio, normalizeTranscriptText } from './providers.js';
import { attachRecordingUploads } from './recordingUploads.js';
import { createPostMeetingBatch, publicBatch } from './postMeetingBatch.js';
import { availableSttModels, QWEN_STT_MODEL, resolveClientLivekitUrl } from './config.js';
import { qwenDiarizationReady, qwenGgufReady } from './qwenCapabilities.js';
import { createItProjectClient } from './itproject/client.js';
import { createStorage } from './storage/index.js';
import { createMcpReview } from './mcpReview.js';
import { QWEN_LIVE_MODEL, qwenLiveCapabilities, validateLiveFinal, speakerAliasKey, applySpeakerAliases } from './qwenLiveConfig.js';
import { QWEN_GGUF_LIVE_MODEL, qwenGgufLiveCapabilities, ggufSessionDiarized } from './qwenGgufLiveConfig.js';
import { MING_LIVE_MODEL, mingLiveCapabilities } from './mingLiveConfig.js';
import {
  isDbConnected,
  saveMeeting,
  saveMeetingSummary,
  savePostMeetingBatch,
  saveTranscripts,
  saveAttendees,
  getMeetingSummaries,
  getArchiveAccess,
  getMeetingDetails,
  verifyEmployeeId,
  getAllEmployees,
  createSchedule,
  getUpcomingSchedules,
  cancelSchedule,
  completeSchedule,
  updateSchedule,
  saveMeetingFile,
  listMeetingFiles,
  getMeetingFile,
} from './db.js';
import {
  createProjectFromSummary,
  createTasksFromSummary,
} from './itproject/create.js';
import {
  updateExistingTaskStatuses,
  editExistingTasks,
  editExistingProjects,
  applySprintOperations,
} from './itproject/edit.js';

const nonEmpty = (value, max = 160) => typeof value === 'string' && Boolean(value.trim()) && value.length <= max;
function scheduleTextError({title, roomName, description}, partial = false) {
  if ((!partial || title !== undefined) && !nonEmpty(title)) return 'Judul rapat wajib diisi, maksimal 160 karakter.';
  if ((!partial || roomName !== undefined) && !nonEmpty(roomName, 128)) return 'Nama ruang wajib diisi, maksimal 128 karakter.';
  if (description !== undefined && (typeof description !== 'string' || description.length > 4000)) {
    return 'Agenda maksimal 4.000 karakter.';
  }
  return null;
}

const requestIdValid = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const publicParticipant = ({ guestSessionHash, guestSessionExpiresAt, ...person }) => person;

const asArray = value => {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return value.trim() ? [value] : [];
    }
  }
  return [];
};

const pdfText = value => {
  if (value === null || value === undefined) return '';
  return String(value);
};

export function createApp(config, { fetchImpl = fetch, livekitProbe, authStore, workspaceStore, sendPush, mcpClient, storage: injectedStorage } = {}) {
  const app = express();
  app.set('trust proxy', 'loopback');
  const store = new MeetingStore(config.dataFile);
  const storage = injectedStorage || createStorage(config);
  const workspace=workspaceStore||new WorkspaceStore();
  const verifier = new TokenVerifier(config.livekitKey, config.livekitSecret);
  const webhookReceiver = new WebhookReceiver(config.livekitKey, config.livekitSecret);
  const roomService = new RoomServiceClient(config.livekitInternalUrl.replace(/^ws/, 'http'), config.livekitKey, config.livekitSecret, { requestTimeout: 1.5 });
  const egressClient = new EgressClient(config.livekitInternalUrl.replace(/^ws/, 'http'), config.livekitKey, config.livekitSecret);
  const probe = livekitProbe || (() => roomService.listRooms());
  const inFlightAudio = new Map();
  const inFlightSummarize = new Map();
  const meetingAudios = new Map();
  const postMeetingBatch = createPostMeetingBatch({ config, store, egress: egressClient, storage, fetchImpl,
    summarize: meeting => summarize(meeting, config, fetchImpl),
    persist: async (meeting, result) => {
      if (config.databaseUrl) {
        await savePostMeetingBatch(meeting, publicBatch(result));
        await saveMeetingSummary(meeting.id, meeting.roomName, result.summary);
      }
      try {
        mcpReview.register(meeting, result.summary);
      } catch (error) {
        console.warn('[ITPROJECT] Sinkronisasi action items dari batch gagal:', {
          meetingId: meeting.id,
          message: error.message,
        });
      }
    },
  });
  const webhookLogs = [];
  const itProject = mcpClient || createItProjectClient(config);
  const mcpReview = createMcpReview({store,client:itProject,destination:config.itprojectMcpUrl,
    plan:(meeting,summary,reviewClient,reviewStore)=>syncActionItemsToItProject(meeting,summary,{reviewClient,reviewStore})});
  const itprojectOAuthPending = new Map();
  const escapeHtml = value =>
    String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[char]);

  const isoDateInJakarta = value => {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(value));

    const values = Object.fromEntries(
      parts.map(({ type, value }) => [type, value])
    );

    return `${values.year}-${values.month}-${values.day}`;
  };
  
  function isTaskActive(task) {
    if (!task) return false;
    // Cek Soft Delete dari IT Project (Laravel/DB)
    if (task.deleted_at !== undefined && task.deleted_at !== null && task.deleted_at !== '') return false;
    if (task.deletedAt !== undefined && task.deletedAt !== null && task.deletedAt !== '') return false;
    if (task.is_deleted === true || task.is_deleted === 1 || task.is_deleted === '1') return false;
    if (task.isDeleted === true || task.isDeleted === 1 || task.isDeleted === '1') return false;
    if (typeof task.status === 'string' && task.status.toLowerCase() === 'deleted') return false;
    if (task.status?.name && typeof task.status.name === 'string' && task.status.name.toLowerCase() === 'deleted') return false;
    return true;
  }

  function flattenTaskTree(tasks = []) {
    return tasks
      .filter(isTaskActive)
      .flatMap(task => [
        task,
        ...flattenTaskTree((task.sub_task_recursive || []).filter(isTaskActive)),
      ]);
  }

  function normalizeTaskReference(value) {
    return String(value || '')
      .normalize('NFKC')
      .toLocaleLowerCase('id-ID')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .replace(/\s+/gu, ' ');
  }

  function taskMatchesReference(candidate, reference) {
    if (!isTaskActive(candidate)) return false;
    const candidateTitle = normalizeTaskReference(candidate.title);
    const normalizedReference = normalizeTaskReference(reference);

    // Abaikan perbedaan spasi, misalnya "balikol" dan "balik kol".
    const compactTitle = candidateTitle.replace(/\s+/g, '');
    const compactReference = normalizedReference.replace(/\s+/g, '');

    if (compactTitle === compactReference) {
      return true;
    }

    // Tetap izinkan frasa khas yang menjadi bagian dari judul lengkap.
    if (
      compactReference.length >= 12 &&
      compactTitle.length >= 12 &&
      (
        compactTitle.includes(compactReference) ||
        compactReference.includes(compactTitle)
      )
    ) {
      return true;
    }

    // Toleransi maksimal 1–2 karakter salah transkripsi untuk referensi panjang.
    if (compactReference.length < 18 || compactTitle.length < 18) {
      return false;
    }

    const maxDistance = Math.min(
      2,
      Math.floor(Math.min(compactTitle.length, compactReference.length) * 0.08)
    );

    if (Math.abs(compactTitle.length - compactReference.length) > maxDistance) {
      return false;
    }

    let previousRow = Array.from(
      { length: compactReference.length + 1 },
      (_, index) => index
    );

    for (let rowIndex = 1; rowIndex <= compactTitle.length; rowIndex++) {
      const currentRow = [rowIndex];
      let rowMinimum = rowIndex;

      for (
        let columnIndex = 1;
        columnIndex <= compactReference.length;
        columnIndex++
      ) {
        const substitutionCost =
          compactTitle[rowIndex - 1] === compactReference[columnIndex - 1]
            ? 0
            : 1;

        currentRow[columnIndex] = Math.min(
          currentRow[columnIndex - 1] + 1,
          previousRow[columnIndex] + 1,
          previousRow[columnIndex - 1] + substitutionCost
        );

        rowMinimum = Math.min(rowMinimum, currentRow[columnIndex]);
      }

      if (rowMinimum > maxDistance) {
        return false;
      }

      previousRow = currentRow;
    }

    return previousRow[compactReference.length] <= maxDistance;
  }


async function syncActionItemsToItProject(
  meeting,
  summary,
  { reviewClient = itProject, reviewStore = store } = {}
) {
  const meetingCreateProjectEnabled = false;

  const requestedActionItems = Array.isArray(summary.actionItems)
    ? summary.actionItems
    : [];
  const requestedProjectCreations = Array.isArray(summary.projectCreations)
    ? summary.projectCreations
    : [];
  const requestedSprintOperations = Array.isArray(summary.sprintOperations)
    ? summary.sprintOperations
    : [];

  // Boleh membuat task baru di project yang ada, tetapi pembuatan project baru dinonaktifkan
  const actionItems = requestedActionItems;
  const projectCreations = meetingCreateProjectEnabled
    ? requestedProjectCreations
    : [];
  const sprintOperations = requestedSprintOperations;

  const taskUpdates = Array.isArray(summary.taskUpdates)
    ? summary.taskUpdates
    : [];
  const taskEdits = Array.isArray(summary.taskEdits)
    ? summary.taskEdits
    : [];
  const projectUpdates = Array.isArray(summary.projectUpdates)
    ? summary.projectUpdates
    : [];

  let targetProjectId = itProject.projectId;
  let existingTasks = [];

  const existingTaskReferences = [
    ...taskUpdates.map(update => update.task),
    ...taskEdits.map(edit => edit.task),
  ].map(reference => String(reference || '').trim());

    const explicitProjectReferences = [
    ...actionItems.map(item => item.project),
    ...sprintOperations.map(operation => operation.project),
    ...projectUpdates.map(update => update.project),
  ]
    .map(reference => normalizeTaskReference(reference))
    .filter(Boolean);

  const normalizedRoomName = normalizeTaskReference(meeting.roomName);

  if (
    !projectCreations.length &&
    !explicitProjectReferences.length &&
    normalizedRoomName
  ) {
    try {
      const result = await reviewClient.userProjects();
      const projects = result.data?.data;

      if (!Array.isArray(projects)) {
        throw new Error('Respons daftar project tidak berisi array data.');
      }

      const paddedRoomName = ` ${normalizedRoomName} `;
      const roomMatches = projects.filter(project => {
        const projectTitle = normalizeTaskReference(project.title);
        return project?.id && projectTitle &&
          paddedRoomName.includes(` ${projectTitle} `);
      });

      if (roomMatches.length === 1) {
        targetProjectId = roomMatches[0].id;

        console.info('[ITPROJECT] Project ditemukan dari judul room.', {
          meetingId: meeting.id,
          roomName: meeting.roomName,
          projectId: targetProjectId,
          projectTitle: roomMatches[0].title,
        });
      } else if (roomMatches.length > 1) {
        console.warn('[ITPROJECT] Project dari judul room tidak unik; sync dilewati.', {
          meetingId: meeting.id,
          roomName: meeting.roomName,
          matches: roomMatches.map(project => ({
            id: project.id,
            title: project.title,
          })),
        });
        return;
      }
    } catch (error) {
      console.warn('[ITPROJECT] Project dari judul room tidak dapat dicari.', {
        meetingId: meeting.id,
        roomName: meeting.roomName,
        message: error.message,
      });
    }
  }
  
    // When there is no configured project ID, resolve task edits/status changes
    // against projects previously created by BaliCall and stored in MeetingStore.
    if (
      !targetProjectId &&
      !projectCreations.length &&
      existingTaskReferences.length
    ) {
      const projectsById = new Map();

      try {
        const projectResult = await reviewClient.userProjects();
        const projects = projectResult.data?.data;

        if (!Array.isArray(projects)) {
          throw new Error('Respons daftar project tidak berisi array data.');
        }

        for (const project of projects) {
          if (!project?.id) continue;

          projectsById.set(project.id, {
            id: project.id,
            title: project.title || '',
            projectNo: project.project_no || null,
          });
        }
      } catch (error) {
        console.warn('[ITPROJECT] Daftar project aktif gagal diperiksa.', {
          meetingId: meeting.id,
          message: error.message,
        });
        return;
      }

      const projectTasksById = new Map();
      let projectLookupFailed = false;

      for (const project of projectsById.values()) {
        try {
          const result = await reviewClient.projectTasks(project.id);
          projectTasksById.set(
            project.id,
            flattenTaskTree(result.data?.data || [])
          );
        } catch (error) {
          projectLookupFailed = true;
          console.warn('[ITPROJECT] Project lokal tidak dapat diperiksa untuk mencari task.', {
            meetingId: meeting.id,
            projectId: project.id,
            title: project.title,
            message: error.message,
          });
        }
      }

      if (projectLookupFailed) {
        console.warn('[ITPROJECT] Sync edit task dilewati: pencarian project lokal tidak lengkap.', {
          meetingId: meeting.id,
        });
        return;
      }

      const resolutions = existingTaskReferences.map(reference => {
        const normalizedReference = normalizeTaskReference(reference);
        let matches = [];

        for (const [projectId, tasks] of projectTasksById) {
          for (const task of tasks) {
            if (taskMatchesReference(task, normalizedReference)) {
              matches.push({ projectId, task });
            }
          }
        }

        // Jika ada duplikat dalam project yang sama, ambil task aktif yang paling baru
        if (matches.length > 1) {
          const projectIds = new Set(matches.map(m => m.projectId));
          if (projectIds.size === 1) {
            matches.sort((a, b) => {
              const timeA = Date.parse(a.task.updated_at || a.task.created_at || '') || 0;
              const timeB = Date.parse(b.task.updated_at || b.task.created_at || '') || 0;
              return timeB - timeA;
            });
            matches = [matches[0]];
          }
        }

        return { reference, matches };
      });

      const matchedProjectIds = new Set(
        resolutions.flatMap(resolution =>
          resolution.matches.map(match => match.projectId)
        )
      );

      if (
        resolutions.some(resolution => resolution.matches.length !== 1) ||
        matchedProjectIds.size !== 1
      ) {
        console.warn('[ITPROJECT] Sync edit task dilewati: referensi task tidak cocok unik ke satu project lokal.', {
          meetingId: meeting.id,
          taskReferences: resolutions.map(resolution => ({
            task: resolution.reference,
            matches: resolution.matches.length,
          })),
          matchingProjects: matchedProjectIds.size,
        });
        return;
      }

      targetProjectId = [...matchedProjectIds][0];
      existingTasks = projectTasksById.get(targetProjectId) || [];

      console.info('[ITPROJECT] Project task lama ditemukan secara dinamis.', {
        meetingId: meeting.id,
        projectId: targetProjectId,
        taskReferences: existingTaskReferences,
      });
    }
    
    if (
      !projectCreations.length &&
      (
        actionItems.length ||
        sprintOperations.length ||
        projectUpdates.length
      ) &&
      !targetProjectId
    ) {
      const projectReferences = [
        ...new Set(
          [
            ...actionItems.map(item => item.project),
            ...sprintOperations.map(operation => operation.project),
            ...projectUpdates.map(update => update.project),
          ]
            .map(normalizeTaskReference)
            .filter(Boolean)
        ),
      ];

      if (projectReferences.length !== 1) {
        console.warn(
          '[ITPROJECT] Task baru dilewati: sebutkan satu project tujuan secara jelas.',
          {
            meetingId: meeting.id,
            projectReferences,
          }
        );
        return;
      }

      const reference = projectReferences[0];
      const matches = new Map();
      let availableProjects = [];

      const addMatchingProject = project => {
        const rawReference = normalizeTaskReference(reference);
        const cleanedReference = rawReference.replace(/^(project|proyek)\s+/u, '');

        const title = normalizeTaskReference(project.title);
        const cleanedTitle = title.replace(/^(project|proyek)\s+/u, '');
        const projectNo = normalizeTaskReference(project.project_no);

        if (
          title === rawReference ||
          title === cleanedReference ||
          cleanedTitle === cleanedReference ||
          projectNo === rawReference ||
          projectNo === cleanedReference ||
          taskMatchesReference(
            { title: project.title || '' },
            reference
          ) ||
          taskMatchesReference(
            { title: project.title || '' },
            cleanedReference
          ) ||
          taskMatchesReference(
            { title: project.project_no || '' },
            cleanedReference
          )
        ) {
          matches.set(project.id, project);
        }
      };

      // Cari dahulu project yang pernah dibuat oleh BaliCall.
      for (const sourceMeeting of reviewStore.meetings.values()) {
        for (const dispatch of Object.values(
          sourceMeeting.itProjectProjectDispatch || {}
        )) {
          if (dispatch.status === 'created') {
            addMatchingProject({
              id: dispatch.projectId,
              title: dispatch.title,
              project_no: dispatch.projectNo,
            });
          }
        }
      }

      // Jika belum ditemukan secara lokal, cari di daftar project akun MCP.
      if (matches.size === 0) {
        try {
          const result = await reviewClient.userProjects();
          const projects = result.data?.data;

          if (!Array.isArray(projects)) {
            throw new Error('Respons daftar project tidak berisi array data.');
          }

          availableProjects = projects;
          projects.forEach(addMatchingProject);
        } catch (error) {
          console.warn(
            '[ITPROJECT] Task baru dilewati: daftar project tidak dapat dicari.',
            {
              meetingId: meeting.id,
              projectReference: reference,
              message: error.message,
            }
          );
          return;
        }
      }

      if (matches.size === 0 && availableProjects.length) {
        const normalizedRoomName = normalizeTaskReference(meeting.roomName);
        const paddedRoomName = ` ${normalizedRoomName} `;

        const roomMatches = availableProjects.filter(project => {
          const projectTitle = normalizeTaskReference(project.title);

          return project?.id &&
            projectTitle &&
            paddedRoomName.includes(` ${projectTitle} `);
        });

        if (roomMatches.length === 1) {
          matches.set(roomMatches[0].id, roomMatches[0]);

          console.info('[ITPROJECT] Project ditemukan dari judul room.', {
            meetingId: meeting.id,
            roomName: meeting.roomName,
            projectId: roomMatches[0].id,
            projectTitle: roomMatches[0].title,
          });
        } else if (roomMatches.length > 1) {
          console.warn('[ITPROJECT] Project dari judul room tidak unik.', {
            meetingId: meeting.id,
            roomName: meeting.roomName,
            matches: roomMatches.map(project => ({
              id: project.id,
              title: project.title,
            })),
          });
          return;
        }
      }

      if (matches.size !== 1) {
        console.warn(
          '[ITPROJECT] Task baru dilewati: project tujuan tidak ditemukan secara unik.',
          {
            meetingId: meeting.id,
            projectReference: reference,
            matches: matches.size,
          }
        );
        return;
      }

      targetProjectId = [...matches.values()][0].id;

      console.info('[ITPROJECT] Project task baru ditemukan secara dinamis.', {
        meetingId: meeting.id,
        projectId: targetProjectId,
        projectReference: reference,
      });
    }

    if (
      !reviewClient.authenticated ||
      (
        !projectCreations.length &&
        (
          actionItems.length ||
          taskUpdates.length ||
          taskEdits.length ||
          sprintOperations.length
        ) &&
        !targetProjectId
      )
    ) {
      console.warn('[ITPROJECT] Sync dilewati: autentikasi atau project tujuan tidak tersedia.', {
        meetingId: meeting.id,
        authenticated: reviewClient.authenticated,
        hasUrl: Boolean(config.itprojectMcpUrl),
        hasAccessToken: Boolean(config.itprojectMcpToken),
        hasRefreshToken: Boolean(config.itprojectOAuthRefreshToken),
        hasConfiguredProject: Boolean(reviewClient.projectId),
        hasTaskType: Boolean(reviewClient.taskTypeId),
        projectCreations: projectCreations.length,
        projectUpdates: projectUpdates.length,
      });
      return;
    }
    
    if (
      !actionItems.length &&
      !taskUpdates.length &&
      !taskEdits.length &&
      !sprintOperations.length &&
      !projectCreations.length &&
      !projectUpdates.length
    ) {
      console.warn('[ITPROJECT] Sync dilewati: ringkasan tidak memiliki action item', {
        meetingId: meeting.id,
      });
      return;
    }

    if (projectCreations.length) {
      const creation = await createProjectFromSummary({
        meeting,
        summary,
        projectCreations,
        taskUpdates,
        taskEdits,
        reviewClient,
        reviewStore,
        escapeHtml,
        isoDateInJakarta,
      });

      if (creation.skipped) {
        return;
      }

      targetProjectId = creation.projectId;
    }

    if (!targetProjectId && actionItems.length) {
      console.warn('[ITPROJECT] Task dilewati: tidak ada ID project tujuan.', {
        meetingId: meeting.id,
      });
      return;
    }

    console.info('[ITPROJECT] Sync dimulai', {
      meetingId: meeting.id,
      actionItems: actionItems.length,
      taskUpdates: taskUpdates.length,
      taskEdits: taskEdits.length,
      projectId: targetProjectId,
      projectUpdates: projectUpdates.length,
      sprintOperations: sprintOperations.length,
    });

    const hasTaskOperations =
      actionItems.length || taskUpdates.length || taskEdits.length;
    let options = {};

    if (hasTaskOperations) {
      const optionsResult = await reviewClient.taskOptions(targetProjectId);
      options = optionsResult.data?.data || {};

      if (!options.taskStatuses || !options.taskPriorities ||
          !options.taskTypes || !options.assignableUsers) {
        throw new Error('Opsi task IT Project tidak lengkap.');
      }
    }

    if (
      targetProjectId &&
      (taskUpdates.length || taskEdits.length) &&
      !existingTasks.length
    ) {
      const existingResult = await reviewClient.projectTasks(targetProjectId);
      existingTasks = flattenTaskTree(existingResult.data?.data || []);
    }

  const createdTaskReferences = actionItems.length
  ? await createTasksFromSummary({
      meeting,
      summary,
      actionItems,
      targetProjectId,
      options,
      reviewClient,
      reviewStore,
      escapeHtml,
      isoDateInJakarta,
      flattenTaskTree,
      taskMatchesReference,
    })
  : [];

      await updateExistingTaskStatuses({
        meeting,
        taskUpdates,
        existingTasks,
        options,
        reviewClient,
        taskMatchesReference,
      });

      await editExistingTasks({
        meeting,
        taskEdits,
        existingTasks,
        options,
        reviewClient,
        normalizeTaskReference,
        flattenTaskTree,
        escapeHtml,
      });

      await editExistingProjects({
        meeting,
        projectUpdates,
        targetProjectId,
        reviewStore,
        reviewClient,
        normalizeTaskReference,
        escapeHtml,
      });

      await applySprintOperations({
        meeting,
        sprintOperations,
        targetProjectId,
        reviewClient,
        flattenTaskTree,
        normalizeTaskReference,
        taskMatchesReference,
        createdTaskReferences,
      });

  }

  app.use('/api', (req,res,next)=>{
    req.requestId=randomUUID();
    res.setHeader('X-Request-ID',req.requestId);
    next();
  });
  app.use(cors((req, callback) => {
    callback(null, {
      credentials: true,
      exposedHeaders: ['X-Request-ID'],
      origin: isOriginAllowed(req.get('Origin'), config, req),
    });
  }));

  // Preserve rawBody buffer for LiveKit cryptographic webhook signature verification
  app.use('/api/profile',express.json({limit:'2mb'}));
  app.use(express.json({
    limit: '256kb',
    type: ['application/json', 'application/webhook+json'],
    verify: (req, _res, buf) => {
      req.rawBody = buf ? buf.toString('utf8') : '';
    },
  }));

  const limitRoomCode = createRoomCodeLimit();
  attachAuth(app, config, authStore, createGuestAccess(store, { getSchedules: getUpcomingSchedules }), { fetchImpl, limitRoomCode });
  attachWorkspaceApi(app,config,workspace);
  const { recordingCapabilities, retryUpload, deleteRecording } = attachRecordingUploads(app, config, {
    fetchImpl, notify: config.authEnabled ? workspace.notify.bind(workspace) : undefined, storage,
  });
  attachAdminApi(app, config, { meetingStore: store, probe, fetchImpl, recordingCapabilities, postMeetingBatch, retryUpload, deleteRecording, roomService });
  const notifications=config.authEnabled?createNotifications({workspace,meetings:()=>store.meetings,schedules:getUpcomingSchedules,config,sendPush}):null;

  app.get('/api/itproject/project-options', asyncRoute(async (_req, res) => {
    if (!config.itprojectProjectCreationTestEnabled) {
      return res.status(404).json({ error: 'Endpoint uji project tidak aktif.' });
    }
    if (!itProject.authenticated) {
      return res.status(401).json({ error: 'Login OAuth IT Project belum dilakukan.' });
    }

    const result = await itProject.projectOptions();
    res.set('Cache-Control', 'no-store').json(result.data);
  }));

  app.post('/api/itproject/projects', asyncRoute(async (req, res) => {
    if (!config.itprojectProjectCreationTestEnabled) {
      return res.status(404).json({ error: 'Endpoint uji project tidak aktif.' });
    }
    if (!itProject.authenticated) {
      return res.status(401).json({ error: 'Login OAuth IT Project belum dilakukan.' });
    }

    const {
      title,
      description,
      emoji,
      start_date: startDate,
      due_date: dueDate,
      status_id: statusId,
      priority_id: priorityId,
    } = req.body || {};

    const validDate = value => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.valueOf()) &&
        parsed.toISOString().slice(0, 10) === value;
    };

    if (!nonEmpty(title, 160) || !nonEmpty(description, 8000) ||
        !nonEmpty(emoji, 16) || !validDate(startDate) ||
        !nonEmpty(statusId, 128) || !nonEmpty(priorityId, 128)) {
      return res.status(400).json({
        error: 'Isi title, description, emoji, start_date, status_id, dan priority_id dengan benar.',
      });
    }

    if (dueDate && (!validDate(dueDate) || dueDate < startDate)) {
      return res.status(400).json({
        error: 'due_date harus berformat YYYY-MM-DD dan tidak boleh sebelum start_date.',
      });
    }

    const result = await itProject.createProject({
      title: title.trim(),
      description,
      emoji,
      start_date: startDate,
      ...(dueDate ? { due_date: dueDate } : {}),
      status_id: statusId,
      priority_id: priorityId,
    });

    res.status(201).set('Cache-Control', 'no-store').json({
      success: true,
      result: result.data,
    });
  }));

  async function dispatchOutboundWebhook(url, payload) {
    if (!url) return;
    try {
      await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.warn('[OUTBOUND WEBHOOK] Dispatch note:', err.message);
    }
  }

  app.get('/api/itproject/task-options', asyncRoute(async (req, res) => {
    if (!config.itprojectProjectCreationTestEnabled) {
      return res.status(404).json({ error: 'Endpoint uji project tidak aktif.' });
    }
    if (!itProject.authenticated) {
      return res.status(401).json({ error: 'Login OAuth IT Project belum dilakukan.' });
    }

    const project = typeof req.query.project === 'string'
      ? req.query.project
      : '';

    if (!nonEmpty(project, 128)) {
      return res.status(400).json({ error: 'Isi project dengan ID project ter-encode.' });
    }

    const result = await itProject.taskOptions(project);
    res.set('Cache-Control', 'no-store').json(result.data);
  }));

  app.post('/api/itproject/tasks', asyncRoute(async (req, res) => {
    if (!config.itprojectProjectCreationTestEnabled) {
      return res.status(404).json({ error: 'Endpoint uji project tidak aktif.' });
    }
    if (!itProject.authenticated) {
      return res.status(401).json({ error: 'Login OAuth IT Project belum dilakukan.' });
    }

    const {
      project,
      title,
      status_id: statusId,
      priority_id: priorityId,
      type_id: typeId,
      task_category_id: taskCategoryId,
      description = '',
    } = req.body || {};

    if (!nonEmpty(project, 128) || !nonEmpty(title, 160) ||
        !nonEmpty(statusId, 128) || !nonEmpty(priorityId, 128) ||
        !nonEmpty(typeId, 128) ||
        (taskCategoryId && !nonEmpty(taskCategoryId, 128)) ||
        typeof description !== 'string' || description.length > 8000) {
      return res.status(400).json({
        error: 'Isi project, title, status_id, priority_id, dan type_id dengan benar.',
      });
    }

    const result = await itProject.createTask({
      project,
      title: title.trim(),
      status_id: statusId,
      priority_id: priorityId,
      type_id: typeId,
      ...(taskCategoryId ? { task_category_id: taskCategoryId } : {}),
      assign_users: [],
      description,
    });

    res.status(201).set('Cache-Control', 'no-store').json({
      success: true,
      result: result.data,
    });
  }));

  app.get(['/api/itproject/oauth/start', '/oauth/start'], (req, res) => {
  if (!config.itprojectOAuthClientId || !config.itprojectOAuthRedirectUri) {
    return res.status(503).send('Konfigurasi OAuth IT Project belum lengkap.');
  }

  const now = Date.now();
  for (const [state, pending] of itprojectOAuthPending) {
    if (pending.expiresAt <= now) itprojectOAuthPending.delete(state);
  }

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  itprojectOAuthPending.set(state, {
    verifier,
    expiresAt: now + 10 * 60 * 1000,
  });

  const authorizeUrl = new URL(
    'https://devitproject.balitower.co.id/oauth/authorize'
  );
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('client_id', config.itprojectOAuthClientId);
  authorizeUrl.searchParams.set('redirect_uri', config.itprojectOAuthRedirectUri);
  authorizeUrl.searchParams.set('scope', 'mcp:use');
  authorizeUrl.searchParams.set('resource', 'https://devitproject.balitower.co.id/mcp');
  authorizeUrl.searchParams.set('state', state);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');

  res.set('Cache-Control', 'no-store').redirect(authorizeUrl.toString());
});

  app.get(['/api/itproject/status', '/oauth/status'], (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      authenticated: itProject.authenticated,
      enabled: itProject.enabled,
      mcpUrl: config.itprojectMcpUrl,
      projectId: config.itprojectProjectId || null,
      taskTypeId: config.itprojectTaskTypeId || null,
      taskStatusName: config.itprojectTaskStatusName || 'To Do',
      hasToken: Boolean(config.itprojectMcpToken),
      tokenExpiresAt: config.itprojectOAuthExpiresAt
        ? new Date(config.itprojectOAuthExpiresAt).toISOString()
        : null,
    });
  });

  app.get(['/api/itproject/oauth/callback', '/oauth/callback'], asyncRoute(async (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const pending = itprojectOAuthPending.get(state);

    itprojectOAuthPending.delete(state);

    if (!pending || pending.expiresAt <= Date.now() || !code) {
      if (itProject.authenticated) {
        return res.set('Cache-Control', 'no-store').send(
          'Login OAuth IT Project sudah aktif. Token telah tersimpan di server/data/itproject-oauth.json dan siap digunakan.'
        );
      }
      return res.status(400).send('Callback OAuth tidak valid atau sudah kedaluwarsa.');
    }

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.itprojectOAuthClientId,
      code,
      redirect_uri: config.itprojectOAuthRedirectUri,
      code_verifier: pending.verifier,
      resource: 'https://devitproject.balitower.co.id/mcp',
    });

    const response = await fetchImpl('https://devitproject.balitower.co.id/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });

    if (!response.ok) {
      return res.status(502).send('IT Project gagal menerbitkan token OAuth.');
    }

    const tokens = await response.json();
    if (!tokens.access_token) {
      return res.status(502).send('Respons OAuth tidak berisi access token.');
    }

    try {
      itProject.setOAuthTokens(tokens);
    } catch (error) {
      console.error('[ITPROJECT] OAuth tokens could not be persisted:', error.message);
      return res.status(500).send(
        'Login OAuth IT Project berhasil. Token tersimpan untuk digunakan kembali setelah backend restart.'
      );
    }

    res.set('Cache-Control', 'no-store').send(
      'Login OAuth IT Project berhasil! Token telah disimpan secara permanen di server/data/itproject-oauth.json dan siap digunakan.'
    );
  }));

  // 1. Health check & provider/database info
  app.get('/api/health', asyncRoute(async (req, res) => {
    let livekitStatus = 'unavailable';
    try { await probe(); livekitStatus = 'reachable'; } catch { /* API health is independent of SFU. */ }
    const llmEffectiveProvider = effectiveLlm(config);
    const off={ready:false,diarization:false};
    const [qwenLive, mingLive, seaLive, qwenGguf, qwenGgufLive] = config.qwen17Only ? [await qwenLiveCapabilities(config,fetchImpl),off,off,false,off] : await Promise.all([qwenLiveCapabilities(config, fetchImpl), mingLiveCapabilities(config, fetchImpl), seaLiveCapabilities(config, fetchImpl), qwenGgufReady(config, fetchImpl), qwenGgufLiveCapabilities(config,fetchImpl)]);
    const seaLivePilotReady = config.seaLivePilotEnabled && seaLive.ready;
    res.json({
      status: 'ok',
      livekitUrl: resolveClientLivekitUrl(config, req),
      livekitStatus,
      llmProvider: config.llmProvider,
      llmModel: config.llmModel,
      llmEffectiveProvider,
      hasLlmKey: llmEffectiveProvider !== 'demo',
      sttProvider: config.sttProvider,
      sttConfigured: config.qwen17Only ? qwenLive.ready : Boolean(config.sttModel && (config.sttModel === QWEN_STT_MODEL ? config.qwenSttBaseUrl : config.sttBaseUrl)),
      sttDiarization: Boolean(config.sttDiarization),
      qwenDiarizationReady: !config.qwen17Only && await qwenDiarizationReady(config, fetchImpl),
      qwenLiveReady: qwenLive.ready,
      qwenGgufReady: qwenGguf,
      qwenGgufLiveReady: qwenGgufLive.ready,
      qwenGgufLiveDiarizationReady: qwenGgufLive.diarization,
      qwenBatchConfigured: postMeetingBatch.configured,
      qwenBatchWorkerReady: await postMeetingBatch.workerReady(),
      qwenLiveDiarizationReady: qwenLive.diarization,
      mingLiveReady: mingLive.ready,
      seaLivePilotReady,
      seaLiveDiarizationReady: seaLivePilotReady && seaLive.diarization,
      sttModel: config.sttModel,
      sttModels: config.qwen17Only ? (qwenLive.ready ? [config.sttModel] : []) : [...availableSttModels(config).filter(model => model !== 'qwen3-asr-0.6b-gguf-q8' || qwenGguf),
        ...(config.liveSttUrl && config.liveSttSecret ? ['whisperlivekit-small'] : []),
        ...(qwenLive.ready ? [QWEN_LIVE_MODEL] : []),
        ...(qwenGgufLive.ready && qwenGgufLive.diarization ? [QWEN_GGUF_LIVE_MODEL] : []),
        ...(mingLive.ready ? [MING_LIVE_MODEL] : []),
        ...(seaLivePilotReady ? [SEA_LIVE_MODEL] : [])],
      database: {
        connected: isDbConnected(),
        configured: Boolean(config.databaseUrl),
      },
      storage: await storage.healthCheck(),
      outboundWebhookConfigured: Boolean(config.outboundWebhookUrl),
      totalWebhookEvents: webhookLogs.length,
    });
  }));

  // 2. Authorized employee directory
  app.get('/api/employees', asyncRoute(async (_req, res) => {
    const list = await getAllEmployees();
    res.json({
      success: true,
      count: list.length,
      databaseConnected: isDbConnected(),
      employees: list,
    });
  }));

  // 3. Generate LiveKit token with database employee verification
  const waitingUserStreams = new Map();
  const waitingHostStreams = new Map();

  function sendSseEvent(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* ignore closed stream */
    }
  }

  function notifyWaitingUser(meetingId, userId, payload) {
    const key = `${meetingId}:${userId}`;
    const listeners = waitingUserStreams.get(key);
    if (!listeners) return;
    for (const res of listeners) sendSseEvent(res, 'status', payload);
  }

  function notifyWaitingHosts(meetingId) {
    const meeting = store.get(meetingId);
    const listeners = waitingHostStreams.get(meetingId);
    if (!listeners || !meeting) return;
    const waitingUsers = (meeting.waitingUsers || []).filter(u => u.status === 'waiting');
    for (const res of listeners) {
      sendSseEvent(res, 'waiting-room', {
        waitingRoom: Boolean(meeting.waitingRoom),
        waitingUsers,
      });
    }
  }

  function canParticipantScreenShare(meeting, participantId) {
    const policy = meeting?.screenSharePolicy || 'all';
    if (policy === 'host') return participantId === meeting.hostId;
    if (policy === 'co-hosts') return participantId === meeting.hostId || (meeting.coHostIds || []).includes(participantId);
    return true;
  }

  function allowedPublishSources(meeting, participantId) {
    const micAllowed = !meeting.participants.get(participantId)?.moderatorMuted;
    const screenAllowed = canParticipantScreenShare(meeting, participantId);
    const sources = [1];
    if (micAllowed) sources.push(2);
    if (screenAllowed) sources.push(3, 4);
    return sources;
  }

  async function syncLivekitPublishPermissions(meeting, targetIds = null) {
    try {
      const liveParticipants = await roomService.listParticipants(meeting.livekitRoom);
      for (const liveParticipant of liveParticipants) {
        if (targetIds && !targetIds.includes(liveParticipant.identity)) continue;
        const perm = liveParticipant.permission || {};
        await roomService.updateParticipant(meeting.livekitRoom, liveParticipant.identity, {
          permission: {
            canSubscribe: perm.canSubscribe ?? true,
            canPublish: perm.canPublish ?? true,
            canPublishData: perm.canPublishData ?? true,
            canPublishSources: allowedPublishSources(meeting, liveParticipant.identity),
          },
        });
      }
    } catch {
      /* LiveKit may be offline in unit tests or between reconnects */
    }
  }

  function syncHostPermissions(meeting, previousHostId) {
    if (meeting.status === 'active' && meeting.screenSharePolicy && meeting.screenSharePolicy !== 'all' &&
        previousHostId !== meeting.hostId) {
      void syncLivekitPublishPermissions(meeting, previousHostId ? [previousHostId, meeting.hostId] : null);
    }
  }

  app.post('/api/token', (req, res, next) => {
    const { intent, roomCode, roomName } = req.body || {};
    if (!req.auth?.user?.isGuest && intent === 'create') return next();
    if (intent === 'join' || roomCode || /^[a-z0-9]{5}$/i.test(String(roomName || '').trim())) {
      return limitRoomCode(req, res, next);
    }
    next();
  }, asyncRoute(async (req, res) => {
    const rawEmployeeId = String(req.body?.employeeId || '').trim();
    if (rawEmployeeId.startsWith('observer-')) {
      new PgAdminStore().recordAudit({
        actorId: req.auth?.user?.employeeId || rawEmployeeId,
        targetId: String(req.body?.roomName || 'unknown'),
        action: 'observer.policy.violation',
        result: 'denied',
        reason: 'Percobaan bergabung sebagai peserta biasa menggunakan identitas pemantau',
      }).catch(() => {});
      return res.status(403).json({ error: 'Identitas pemantau tidak dapat bergabung sebagai peserta biasa.' });
    }
    if (req.auth) req.body = { ...req.body, employeeId: req.auth.user.employeeId, employeeName: req.auth.user.name, department: req.auth.user.department };
    let { roomName, employeeId, employeeName, department = 'General', roomCode, intent, waitingRoom } = req.body || {};
    if (!nonEmpty(department)) department = 'General';

    let targetCode = roomCode ? String(roomCode).trim().toUpperCase() : null;
    if (intent === 'join' || !roomName) {
      if (!targetCode && roomName && /^[A-Za-z0-9]{5}$/.test(String(roomName).trim())) {
        targetCode = String(roomName).trim().toUpperCase();
      }
      if (!roomName && targetCode) {
        roomName = targetCode;
      }
    }

    let guestMeeting = req.auth?.user.isGuest && req.auth.user.guestMeetingId ? store.get(req.auth.user.guestMeetingId) : null;
    if (req.auth?.user.isGuest) {
      const currentGuestActive = guestMeeting && guestMeeting.status === 'active' && !guestMeeting.attendanceFinalization && !guestMeeting.closingForUploads;
      if (!currentGuestActive) {
        // Guest's previous meeting ended; allow joining a new active room if they provide a valid 5-digit room code.
        const candidateCode = targetCode || (roomName && /^[A-Za-z0-9]{5}$/.test(roomName.trim()) ? roomName.trim().toUpperCase() : null);
        if (!candidateCode) {
          return res.status(404).json({ error: 'Rapat sebelumnya telah berakhir. Masukkan 5 digit kode ruang rapat aktif untuk bergabung lagi.' });
        }
        const nextActive = [...store.meetings.values()].find(m =>
          m.status === 'active' &&
          !m.attendanceFinalization &&
          !m.closingForUploads &&
          m.roomCode &&
          m.roomCode.toUpperCase() === candidateCode
        );
        if (!nextActive) {
          return res.status(404).json({ error: 'Ruang rapat dengan kode tersebut tidak ditemukan atau sudah berakhir. Periksa kembali 5 digit kode ruang Anda.' });
        }
        guestMeeting = nextActive;
        roomName = nextActive.roomName;
        targetCode = nextActive.roomCode;
      } else {
        const matchByName = roomName && roomName.trim() === guestMeeting.roomName;
        const matchByCode = targetCode && guestMeeting.roomCode && targetCode.toUpperCase() === guestMeeting.roomCode.toUpperCase();
        const matchByRoomNameAsCode = roomName && guestMeeting.roomCode && roomName.trim().toUpperCase() === guestMeeting.roomCode.toUpperCase();
        if (roomName && !matchByName && !matchByCode && !matchByRoomNameAsCode) {
          return res.status(403).json({ error: 'Undangan tamu tidak berlaku untuk ruang ini.' });
        }
        roomName = guestMeeting.roomName;
        targetCode = guestMeeting.roomCode || targetCode;
      }
    }

    if (![roomName, employeeId, employeeName].every(value => nonEmpty(value))) {
      return res.status(400).json({ error: 'Nama ruang, ID pengguna, dan nama lengkap wajib diisi (maksimal 160 karakter).' });
    }

    const cleanId = employeeId.trim();
    if (cleanId.startsWith('observer-')) {
      new PgAdminStore().recordAudit({
        actorId: req.auth?.user?.employeeId || cleanId,
        targetId: roomName || 'unknown',
        action: 'observer.policy.violation',
        result: 'denied',
        reason: 'Percobaan bergabung sebagai peserta biasa menggunakan identitas pemantau',
      }).catch(() => {});
      return res.status(403).json({ error: 'Identitas pemantau tidak dapat bergabung sebagai peserta biasa.' });
    }

    // Verify employee ID format and database registration
    if (config.verifyEmployeeId && !req.auth?.user.isGuest) {
      const empCheck = await verifyEmployeeId(cleanId);
      if (!empCheck.valid) {
        if (empCheck.formatError) {
          console.warn(`[AUTH] ⚠️ Format ID Salah: "${cleanId}"`);
          return res.status(400).json({
            error: 'Format ID Salah.',
            code: 'INVALID_ID_FORMAT',
            employeeId: cleanId,
            hint: 'Format resmi ID karyawan harus berupa "BT-XXXXX" (contoh: BT-10492).',
          });
        }

        const errorMsg = empCheck.inactive
          ? `Akses ditolak: Status karyawan dengan ID "${cleanId}" sedang non-aktif.`
          : `Akses ditolak: Employee ID "${cleanId}" tidak terdaftar di database resmi perusahaan. Harap periksa kembali ID Anda atau hubungi admin.`;

        console.warn(`[AUTH] ⛔ Access denied for Employee ID "${cleanId}": ${empCheck.reason}`);
        return res.status(403).json({
          error: errorMsg,
          code: 'EMPLOYEE_NOT_FOUND',
          employeeId: cleanId,
          verifiedAgainstDb: empCheck.checked,
        });
      }

      // Use authoritative name and department from company DB if registered
      if (empCheck.employee?.name) employeeName = empCheck.employee.name;
      if (empCheck.employee?.department) department = empCheck.employee.department;
      if(req.auth)employeeName=req.auth.user.name;
    }

    const allowNameLookup = intent !== 'create' && !targetCode;
    let active = [...store.meetings.values()].find(meeting => {
      if (meeting.status !== 'active' || meeting.attendanceFinalization) return false;
      if (targetCode && meeting.roomCode && meeting.roomCode.toUpperCase() === targetCode) return true;
      if (allowNameLookup && roomName && meeting.roomName === roomName.trim()) return true;
      if (intent !== 'create' && roomName && meeting.roomCode && meeting.roomCode.toUpperCase() === roomName.trim().toUpperCase()) return true;
      return false;
    });

    let scheduled = null;
    let scheduledHostId = '';

    if (!guestMeeting) {
      const schedules = await getUpcomingSchedules().catch(() => []);
      const now = Date.now();
      const cleanRoom = roomName ? roomName.trim() : '';
      const upperRoom = cleanRoom.toUpperCase();

      scheduled = schedules.find(item => {
        if (item.status === 'cancelled' || item.status === 'ended' || Date.parse(item.scheduledEnd) <= now) return false;
        if (targetCode && item.roomCode && item.roomCode.toUpperCase() === targetCode) return true;
        if (intent !== 'create' && upperRoom && item.roomCode && item.roomCode.toUpperCase() === upperRoom) return true;
        if (allowNameLookup && cleanRoom && item.roomName && item.roomName.toLowerCase() === cleanRoom.toLowerCase()) return true;
        return false;
      }) || null;

      scheduledHostId = scheduled?.hostId || '';

      // Creating a room must not silently join a different meeting by code.
      if (intent === 'create' && (active || scheduled)) {
        return res.status(409).json({ error: 'Kode ruang sudah digunakan. Acak ulang kode untuk membuat rapat baru.' });
      }
      if (scheduled && !active) {
        active = store.ensureScheduledRoom({
          roomName: scheduled.roomName,
          roomCode: scheduled.roomCode,
          hostId: scheduledHostId || cleanId,
          creatorDepartment: scheduled.department || '',
          scheduleId: scheduled.id,
          scheduledStart: scheduled.scheduledStart,
          scheduledEnd: scheduled.scheduledEnd,
        });
      }
    }

    if (intent === 'join' && !active && !guestMeeting) {
      return res.status(404).json({
        error: 'Ruang rapat dengan kode tersebut tidak ditemukan atau sudah berakhir. Periksa kembali 5 digit kode ruang Anda.'
      });
    }

    const duplicate = active?.participants.get(cleanId);
    if (duplicate && !duplicate.leftAt && (!req.auth?.user.isGuest || duplicate.guestTokenIssued) && Date.now() - Date.parse(duplicate.lastSeen) < 45000) {
      return res.status(409).json({ error: 'Akun ini sudah terhubung di ruang rapat ini pada tab atau perangkat lain.' });
    }

    const targetWaitingMeeting = guestMeeting || active;
    if (targetWaitingMeeting?.waitingRoom) {
      const isPrivileged = cleanId === targetWaitingMeeting.hostId ||
        (cleanId === targetWaitingMeeting.hostSubstitution?.hostId && !duplicate?.kickedAt && !req.auth?.user?.isGuest) ||
        (targetWaitingMeeting.coHostIds || []).includes(cleanId);
      const isAdmitted = (targetWaitingMeeting.admittedIds || []).includes(cleanId);
      if (!isPrivileged && !isAdmitted) {
        store.transact(() => {
          if (!Array.isArray(targetWaitingMeeting.waitingUsers)) targetWaitingMeeting.waitingUsers = [];
          const existingIdx = targetWaitingMeeting.waitingUsers.findIndex(u => u.id === cleanId);
          const entry = {
            id: cleanId,
            name: employeeName.trim(),
            department: department.trim(),
            isGuest: Boolean(req.auth?.user?.isGuest),
            requestedAt: new Date().toISOString(),
            status: 'waiting',
          };
          if (existingIdx >= 0) targetWaitingMeeting.waitingUsers[existingIdx] = entry;
          else targetWaitingMeeting.waitingUsers.push(entry);
        });
        notifyWaitingHosts(targetWaitingMeeting.id);
        return res.status(202).json({
          waiting: true,
          meetingId: targetWaitingMeeting.id,
          roomName: targetWaitingMeeting.roomName,
          roomCode: targetWaitingMeeting.roomCode,
        });
      }
    }

    const previousHostId = targetWaitingMeeting?.hostId;
    const meeting = guestMeeting || store.join(active ? active.roomName : (scheduled ? scheduled.roomName : roomName.trim()), {
      employeeId: cleanId,
      employeeName: employeeName.trim(),
      department: department.trim(),
      hostId: scheduledHostId || (active?.hostId || cleanId),
      roomCode: (active && active.roomCode) || (scheduled && scheduled.roomCode) || targetCode || undefined,
      intent,
      waitingRoom: Boolean(waitingRoom),
    }, { requireExisting: intent === 'join' && !active && !scheduled });
    if (previousHostId) syncHostPermissions(meeting, previousHostId);
    if (guestMeeting) store.transact(() => {
      let person = meeting.participants.get(cleanId);
      let prevPerson = null;
      if (!person || !person.guestSessionHash) {
        for (const m of store.meetings.values()) {
          if (m.id === meeting.id) continue;
          const candidate = m.participants.get(cleanId);
          if (candidate?.guestSessionHash) {
            prevPerson = candidate;
            break;
          }
        }
      }
      if (!person) {
        person = {
          employeeId: cleanId,
          employeeName: employeeName.trim(),
          department: department.trim() || 'Tamu',
          isGuest: true,
          joinedAt: null,
          leftAt: null,
          connected: false,
          lastSeen: new Date().toISOString(),
        };
        meeting.participants.set(cleanId, person);
      }
      if (!person.guestSessionHash && prevPerson?.guestSessionHash) {
        person.guestSessionHash = prevPerson.guestSessionHash;
        person.guestSessionExpiresAt = prevPerson.guestSessionExpiresAt;
      }
      person.guestTokenIssued = true;
      person.leftAt = null;
      person.lastSeen = new Date().toISOString();
    });

    // Asynchronously record meeting in PostgreSQL if configured
    saveMeeting(meeting).catch(() => {});
    const participant = meeting.participants.get(cleanId);
    const microphoneIsRestricted = Boolean(participant?.moderatorMuted);

    const at = new AccessToken(config.livekitKey, config.livekitSecret, {
      identity: cleanId,
      name: employeeName.trim(),
      ttl: '12h',
      metadata: JSON.stringify({
        meetingId: meeting.id,
        department: department.trim(),
        employeeId: cleanId,
        isGuest: Boolean(req.auth?.user.isGuest),
      }),
    });

    const grant = {
      room: meeting.livekitRoom,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: true,
    };

    if (microphoneIsRestricted || !canParticipantScreenShare(meeting, cleanId)) {
      // TrackSource: camera=1, microphone=2,
      // screen_share=3, screen_share_audio=4.
      grant.canPublishSources = allowedPublishSources(meeting, cleanId);
    }

    at.addGrant(grant);

    res.json({
      token: await at.toJwt(),
      url: resolveClientLivekitUrl(config, req),
      roomName: meeting.roomName,
      roomCode: meeting.roomCode,
      meetingId: meeting.id,
      startedAt: meeting.createdAt,
      serverNow: new Date().toISOString(),
      waitingRoom: Boolean(meeting.waitingRoom),
      screenSharePolicy: meeting.screenSharePolicy || 'all',
      chatDisabled: Boolean(meeting.chatDisabled),
      breakout: meeting.breakout || null,
      poll: serializePollItem(meeting.poll, req.speakerId),
      pollHistory: [...(meeting.pollHistory || [])].reverse().map(p => serializePollItem(p, req.speakerId)),
      sttProvider: config.sttProvider,
    });
  }));

  // 4. Meeting scheduling & calendar endpoints
  app.get('/api/schedules', asyncRoute(async (_req, res) => {
    const rawSchedules = await getUpcomingSchedules();
    const now = Date.now();
    const schedules = rawSchedules.map(item => {
      if (item.status !== 'cancelled' && item.status !== 'ended' && Date.parse(item.scheduledEnd) > now) {
        const room = store.ensureScheduledRoom({
          roomName: item.roomName,
          roomCode: item.roomCode,
          hostId: item.hostId,
          creatorDepartment: item.department || '',
          scheduleId: item.id,
          scheduledStart: item.scheduledStart,
          scheduledEnd: item.scheduledEnd,
        });
        return { ...item, roomCode: room.roomCode };
      }
      return item;
    });
    res.json({
      success: true,
      count: schedules.length,
      schedules,
    });
  }));

  app.post('/api/schedules', asyncRoute(async (req, res) => {
    if (req.auth) req.body = { ...req.body, hostId: req.auth.user.employeeId, hostName: req.auth.user.name, department: req.auth.user.department };
    const {
      roomName,
      title,
      description = '',
      hostId = '',
      hostName = '',
      department = 'General',
      scheduledStart,
      scheduledEnd,
    } = req.body || {};

    const textError = scheduleTextError({title, roomName, description});
    if (textError) return res.status(400).json({ error: textError });
    if (typeof hostId !== 'string' || hostId.length > 64 || typeof hostName !== 'string' || hostName.length > 128) {
      return res.status(400).json({ error: 'Batas NIK 64 karakter dan nama penyelenggara 128 karakter.' });
    }

    if (!scheduledStart || !scheduledEnd) {
      return res.status(400).json({ error: 'Waktu mulai dan waktu selesai rapat wajib ditentukan.' });
    }

    const startTime = Date.parse(scheduledStart);
    const endTime = Date.parse(scheduledEnd);

    if (isNaN(startTime) || isNaN(endTime)) {
      return res.status(400).json({ error: 'Format tanggal atau waktu rapat tidak valid.' });
    }

    // Validation: Start time cannot be in the past (allow 60s tolerance for network latency)
    if (startTime < Date.now() - 60000) {
      return res.status(400).json({
        error: 'Waktu mulai rapat tidak boleh di masa lalu. Harap pilih tanggal dan jam yang akan datang.',
        code: 'PAST_TIME_NOT_ALLOWED',
      });
    }

    // Validation: End time must be after start time
    if (endTime <= startTime) {
      return res.status(400).json({
        error: 'Waktu selesai rapat harus setelah waktu mulai.',
        code: 'INVALID_TIME_RANGE',
      });
    }

    // Host Employee verification if provided and enabled
    let finalHostName = hostName || 'Penyelenggara BaliCall';
    let finalDepartment = department || 'General';
    if (hostId && config.verifyEmployeeId) {
      const cleanHostId = hostId.trim();
      const empCheck = await verifyEmployeeId(cleanHostId);
      if (!empCheck.valid) {
        if (empCheck.formatError) {
          return res.status(400).json({
            error: 'Format ID Salah.',
            code: 'INVALID_ID_FORMAT',
            hostId: cleanHostId,
          });
        }
        return res.status(403).json({
          error: `Host ID "${cleanHostId}" tidak terdaftar di database karyawan.`,
          code: 'EMPLOYEE_NOT_FOUND',
        });
      }
      if (empCheck.employee) {
        finalHostName = empCheck.employee.name;
        finalDepartment = empCheck.employee.department;
      }
    }

    const requestedRoomCode = typeof req.body?.roomCode === 'string' && /^[A-Za-z0-9]{5}$/.test(req.body.roomCode.trim())
      ? req.body.roomCode.trim().toUpperCase()
      : store.generateUniqueRoomCode();

    const schedule = await createSchedule({
      roomName: roomName.trim(),
      roomCode: requestedRoomCode,
      title: title.trim(),
      description: (description || '').trim(),
      hostId: (hostId || '').trim(),
      hostName: finalHostName,
      department: finalDepartment,
      scheduledStart,
      scheduledEnd,
    });

    const scheduledRoom = store.ensureScheduledRoom({
      roomName: schedule.roomName,
      roomCode: schedule.roomCode || requestedRoomCode,
      hostId: schedule.hostId,
      creatorDepartment: schedule.department || '',
      scheduleId: schedule.id,
      scheduledStart: schedule.scheduledStart,
      scheduledEnd: schedule.scheduledEnd,
    });
    schedule.roomCode = scheduledRoom.roomCode;

    res.status(201).json({
      success: true,
      schedule,
    });
  }));

  app.delete('/api/schedules/:id', asyncRoute(async (req, res) => {
    const { id } = req.params;
    if (req.auth) {
      const schedule = (await getUpcomingSchedules()).find(item => item.id === id);
      if (!schedule) return res.status(404).json({ error: 'Jadwal rapat tidak ditemukan.' });
      if (schedule.hostId !== req.auth.user.employeeId) return res.status(403).json({ error: 'Hanya penyelenggara yang dapat mengubah jadwal ini.' });
    }
    const ok = await cancelSchedule(id);
    if (!ok) {
      return res.status(404).json({ error: 'Jadwal rapat tidak ditemukan atau sudah dibatalkan.' });
    }
    res.json({ success: true, message: 'Jadwal rapat berhasil dibatalkan.' });
  }));

  app.put('/api/schedules/:id', asyncRoute(async (req, res) => {
    const { id } = req.params;
    if (req.auth) {
      const schedule = (await getUpcomingSchedules()).find(item => item.id === id);
      if (!schedule) return res.status(404).json({ error: 'Jadwal rapat tidak ditemukan.' });
      if (schedule.hostId !== req.auth.user.employeeId) return res.status(403).json({ error: 'Hanya penyelenggara yang dapat mengubah jadwal ini.' });
    }
    const {
      scheduledStart,
      scheduledEnd,
      title,
      description,
      roomName,
    } = req.body || {};

    if (!scheduledStart || !scheduledEnd) {
      return res.status(400).json({ error: 'Waktu mulai dan waktu selesai rapat baru wajib ditentukan.' });
    }

    const startTime = Date.parse(scheduledStart);
    const endTime = Date.parse(scheduledEnd);

    if (isNaN(startTime) || isNaN(endTime)) {
      return res.status(400).json({ error: 'Format tanggal atau waktu rapat tidak valid.' });
    }

    // Validation: Start time cannot be in the past (allow 60s tolerance for network latency)
    if (startTime < Date.now() - 60000) {
      return res.status(400).json({
        error: 'Waktu mulai rapat tidak boleh di masa lalu. Harap pilih tanggal dan jam yang akan datang.',
        code: 'PAST_TIME_NOT_ALLOWED',
      });
    }

    // Validation: End time must be after start time
    if (endTime <= startTime) {
      return res.status(400).json({
        error: 'Waktu selesai rapat harus setelah waktu mulai.',
        code: 'INVALID_TIME_RANGE',
      });
    }

    const textError = scheduleTextError({title, roomName, description}, true);
    if (textError) return res.status(400).json({ error: textError });
    const updated = await updateSchedule(id, {
      scheduledStart,
      scheduledEnd,
      title: title ? title.trim() : undefined,
      description: description !== undefined ? description.trim() : undefined,
      roomName: roomName ? roomName.trim() : undefined,
    });

    if (!updated) {
      return res.status(404).json({ error: 'Jadwal rapat tidak ditemukan atau sudah dibatalkan.' });
    }

    const syncedRoom = store.ensureScheduledRoom({
      roomName: updated.roomName,
      roomCode: updated.roomCode,
      hostId: updated.hostId,
      creatorDepartment: updated.department || '',
      scheduleId: updated.id,
      scheduledStart: updated.scheduledStart,
      scheduledEnd: updated.scheduledEnd,
    });
    updated.roomCode = syncedRoom.roomCode;

    res.json({
      success: true,
      message: 'Jadwal rapat berhasil diperbarui.',
      schedule: updated,
    });
  }));

  async function reviewActor(req, id) {
    const meeting=store.get(id);
    if (!meeting) throw new ServiceError('Rapat tidak ditemukan.',404);
    if (req.auth?.user?.isGuest) throw new ServiceError('Tamu tidak dapat meninjau pengiriman MCP.',403);
    let actor=req.auth?.user?.employeeId;
    if (!actor) {
      const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (token) {
        let claims;
        try { claims=await verifier.verify(token); } catch { throw new ServiceError('Sesi akses rapat tidak valid.',401); }
        if (claims.video?.room!==meeting.livekitRoom || !claims.video?.roomJoin) throw new ServiceError('Sesi tidak sesuai rapat.',403);
        actor=claims.sub;
      }
    }
    if (!actor) throw new ServiceError('Masuk sebagai host untuk meninjau.',401);
    if (actor!==meeting.hostId) throw new ServiceError('Hanya host rapat yang dapat mengakses tinjauan MCP.',403);
    return actor;
  }
  app.get('/api/mcp-reviews/:id',asyncRoute(async(req,res)=>{
    const actor=await reviewActor(req,req.params.id);
    res.set('Cache-Control','no-store').json(await mcpReview.review(req.params.id,actor));
  }));
  app.post('/api/mcp-reviews/:id/decision',asyncRoute(async(req,res)=>{
    const actor=await reviewActor(req,req.params.id);
    res.set('Cache-Control','no-store').json(await mcpReview.decide(req.params.id,actor,req.body || {}));
  }));

  // Meeting authorization middleware
  app.use('/api/meetings/:id', asyncRoute(async (req, res, next) => {
    if (
      ['db-summaries', 'db-details'].includes(req.params.id)
      || req.path === '/recording'
      || req.path === '/recording/download'
      || req.path.startsWith('/export')
      || (req.method === 'GET' && (req.path === '/waiting-status' || req.path === '/waiting-events'))
      || (req.method === 'GET' && (req.path === '/files' || /^\/files\/[^/]+\/download$/.test(req.path)))
    ) return next();
    const meeting = store.get(req.params.id);
    if (!meeting) return res.status(404).json({ error: 'Meeting session not found' });
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    // Archive readers may no longer have a LiveKit token. Only actual attendees
    // can read closed-room polls by account. All writes still require a room token.
    const pollRead = req.method === 'GET' && req.path === '/polls' && req.auth?.user;
    if (pollRead && !token && !req.headers.authorization && !pollRead.isGuest && meeting.status === 'ended') {
      const attendee = meeting.participants.get(pollRead.employeeId);
      if (attendee?.joinedAt && !attendee.isGuest) {
        req.meetingId = meeting.id;
        req.speakerId = pollRead.employeeId;
        return next();
      }
    }
    // An authenticated account without room access has not lost its login session.
    const tokenError = message => pollRead
      ? res.status(403).json({ error: 'Akses hasil polling tidak tersedia.', code: 'POLL_ACCESS_DENIED' })
      : res.status(401).json({ error: message });
    if (!token) return tokenError('A meeting token is required');
    let claims;
    try { claims = await verifier.verify(token); } catch { return tokenError('Meeting token is invalid or expired'); }
    if (claims.sub?.startsWith('observer-') || claims.metadata?.includes('"isObserver":true') || claims.video?.hidden) {
      new PgAdminStore().recordAudit({
        actorId: claims.sub,
        targetId: meeting.id,
        action: 'observer.policy.violation',
        result: 'denied',
        reason: `Percobaan mutasi ilegal ${req.method} ${req.path} oleh token pemantau`,
      }).catch(() => {});
      return res.status(403).json({
        error: 'Mode pemantau pribadi hanya memiliki akses baca (read-only) dan tidak diizinkan mengubah status rapat.',
        code: 'OBSERVER_READ_ONLY',
      });
    }
    if (claims.video?.room !== meeting.livekitRoom || !claims.video?.roomJoin || !meeting.participants.has(claims.sub)) return res.status(403).json({ error: 'This token cannot access the meeting' });
    req.meetingId = meeting.id;
    if (req.auth && claims.sub !== req.auth.user.employeeId) return res.status(403).json({ error: 'Token rapat bukan milik akun ini.' });
    req.speakerId = claims.sub;
    next();
  }));

  async function getMeetingRecordingInfo(meetingId, storeMeeting = null) {
    return storage.egress.getRecordingInfo(meetingId, storeMeeting);
  }

  function writable(req, res) {
    const meeting = store.get(req.meetingId);
    if (meeting.status !== 'active' || meeting.closingForUploads || meeting.participants.get(req.speakerId).leftAt) {
      res.status(409).json({ error: 'You have left this meeting. Start or join another session to add speech.' });
      return false;
    }
    return true;
  }

  function requireMeetingManager(req, res, allowedRoles = ['host', 'co-host']) {
    const meeting = store.get(req.meetingId);

    if (!meeting || meeting.status !== 'active') {
      res.status(409).json({ error: 'Meeting tidak aktif atau tidak ditemukan.' });
      return null;
    }

    const actor = meeting.participants.get(req.speakerId);

    if (!actor || actor.leftAt) {
      res.status(403).json({ error: 'Peserta tidak lagi aktif dalam meeting.' });
      return null;
    }

    if (req.auth?.user?.isGuest) {
      res.status(403).json({ error: 'Tamu tidak memiliki izin mengelola peserta.' });
      return null;
    }

    const role = actor.employeeId === meeting.hostId
      ? 'host'
      : (meeting.coHostIds || []).includes(actor.employeeId)
        ? 'co-host'
        : 'participant';

    if (!allowedRoles.includes(role)) {
      res.status(403).json({ error: 'Anda tidak memiliki izin untuk tindakan ini.' });
      return null;
    }

    return { meeting, actor, role };
  }

  app.patch(
    '/api/meetings/:id/participants/:participantId/role',
    (req, res) => {
      const access = requireMeetingManager(req, res, ['host']);
      if (!access) return;

      const { role } = req.body || {};

      if (!['host', 'co-host', 'participant'].includes(role)) {
        return res.status(400).json({
          error: 'Role harus host, co-host, atau participant.',
        });
      }

      if (role === 'host') {
        const result = store.transferHost(req.meetingId, req.speakerId, req.params.participantId);
        void syncLivekitPublishPermissions(access.meeting, [req.speakerId, req.params.participantId]);
        return res.json({ success: true, participant: result });
      }

      const result = store.setCoHost(
        req.meetingId,
        req.speakerId,
        req.params.participantId,
        role === 'co-host'
      );
      void syncLivekitPublishPermissions(access.meeting, [req.params.participantId]);

      res.json({ success: true, participant: result });
    }
  );

  app.patch('/api/meetings/:id/permissions', asyncRoute(async (req, res) => {
    const access = requireMeetingManager(req, res, ['host']);
    if (!access) return;
    const { screenSharePolicy, chatDisabled } = req.body || {};
    if (screenSharePolicy !== undefined && !['all', 'co-hosts', 'host'].includes(screenSharePolicy)) {
      return res.status(400).json({ error: 'Kebijakan berbagi layar harus all, co-hosts, atau host.' });
    }
    if (chatDisabled !== undefined && typeof chatDisabled !== 'boolean') {
      return res.status(400).json({ error: 'Nilai chatDisabled harus berupa boolean.' });
    }
    const previousPolicy = access.meeting.screenSharePolicy || 'all';
    store.transact(() => {
      if (screenSharePolicy !== undefined) access.meeting.screenSharePolicy = screenSharePolicy;
      if (chatDisabled !== undefined) access.meeting.chatDisabled = chatDisabled;
    });
    if (screenSharePolicy !== undefined && screenSharePolicy !== previousPolicy) {
      await syncLivekitPublishPermissions(access.meeting);
    }
    res.json({
      success: true,
      screenSharePolicy: access.meeting.screenSharePolicy || 'all',
      chatDisabled: Boolean(access.meeting.chatDisabled),
    });
  }));

  app.post('/api/meetings/:id/breakout-rooms', (req, res) => {
    const access = requireMeetingManager(req, res, ['host']);
    if (!access) return;
    const { roomCount, mode, assignments: rawAssignments } = req.body || {};
    const count = Number(roomCount);
    if (!Number.isInteger(count) || count < 2 || count > 10) {
      return res.status(400).json({ error: 'Jumlah breakout room harus antara 2 hingga 10.' });
    }
    if (!['auto', 'choice', 'manual'].includes(mode)) {
      return res.status(400).json({ error: 'Mode pembagian harus auto, choice, atau manual.' });
    }
    const rooms = Array.from({ length: count }, (_, idx) => ({
      id: idx + 1,
      name: `Room ${idx + 1}`,
      livekitRoom: `breakout-${access.meeting.id}-${idx + 1}`,
    }));
    const assignments = {};
    if (mode === 'auto') {
      const candidates = [...access.meeting.participants.values()].filter(
        p => !p.leftAt && p.employeeId !== access.meeting.hostId
      );
      candidates.forEach((p, idx) => {
        assignments[p.employeeId] = rooms[idx % rooms.length].id;
      });
    } else if (mode === 'manual' && rawAssignments && typeof rawAssignments === 'object' && !Array.isArray(rawAssignments)) {
      const validRoomIds = new Set(rooms.map(r => r.id));
      for (const [empId, rId] of Object.entries(rawAssignments)) {
        const roomIdNum = Number(rId);
        if (typeof empId === 'string' && empId.trim() && validRoomIds.has(roomIdNum)) {
          assignments[empId.trim()] = roomIdNum;
        }
      }
    }
    const breakout = {
      active: true,
      mode,
      rooms,
      assignments,
      createdAt: new Date().toISOString(),
    };
    store.transact(() => {
      access.meeting.breakout = breakout;
    });
    res.status(201).json({ breakout });
  });

  function serializePollItem(poll, speakerId) {
    if (!poll) return null;
    const endsAtMs = Date.parse(poll.endsAt);
    const isRunning = Boolean(poll.active) && Number.isFinite(endsAtMs) && Date.now() < endsAtMs;
    const counts = poll.options.map(() => 0);
    const votes = poll.votes || {};
    let totalVotes = 0;
    for (const optionIdx of Object.values(votes)) {
      if (Number.isInteger(optionIdx) && optionIdx >= 0 && optionIdx < counts.length) {
        counts[optionIdx] += 1;
        totalVotes += 1;
      }
    }
    const maxVotes = counts.length ? Math.max(...counts) : 0;
    const winners = maxVotes > 0
      ? poll.options.filter((_, idx) => counts[idx] === maxVotes)
      : [];
    const myVote = speakerId && Number.isInteger(votes[speakerId]) ? votes[speakerId] : null;
    return {
      id: poll.id,
      active: isRunning,
      title: poll.title,
      options: poll.options,
      counts,
      totalVotes,
      winners,
      durationMinutes: poll.durationMinutes,
      createdAt: poll.createdAt,
      endsAt: poll.endsAt,
      closedAt: poll.closedAt || null,
      myVote,
    };
  }

  app.get('/api/meetings/:id/polls', asyncRoute(async (req, res) => {
    if (!(await authorizeMeetingFileRead(req, res))) return;
    const meeting = store.get(req.params.id);
    const viewerId = req.speakerId || req.auth?.user?.employeeId || null;
    const polls = [...(meeting?.pollHistory || [])]
      .reverse()
      .map(p => serializePollItem(p, viewerId));
    res.json({ polls });
  }));

  app.post('/api/meetings/:id/polls', (req, res) => {
    const access = requireMeetingManager(req, res, ['host']);
    if (!access) return;
    const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!rawTitle || rawTitle.length > 200) {
      return res.status(400).json({ error: 'Judul polling wajib diisi (maksimal 200 karakter).' });
    }
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
    const options = rawOptions
      .map(opt => (typeof opt === 'string' ? opt.trim() : ''))
      .filter(Boolean)
      .slice(0, 10);
    if (options.length < 2) {
      return res.status(400).json({ error: 'Polling harus memiliki minimal 2 opsi.' });
    }
    if (options.some(opt => opt.length > 120)) {
      return res.status(400).json({ error: 'Setiap opsi polling maksimal 120 karakter.' });
    }
    const durationMinutes = Number(req.body?.durationMinutes ?? 5);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 120) {
      return res.status(400).json({ error: 'Durasi polling harus antara 1 hingga 120 menit.' });
    }
    const createdAt = new Date().toISOString();
    const endsAt = new Date(Date.now() + durationMinutes * 60_000).toISOString();
    const newPoll = {
      id: `poll-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      active: true,
      title: rawTitle,
      options,
      durationMinutes,
      createdAt,
      endsAt,
      closedAt: null,
      votes: {},
    };
    store.transact(() => {
      if (access.meeting.poll) {
        access.meeting.poll.active = false;
        access.meeting.poll.closedAt = createdAt;
      }
      if (!Array.isArray(access.meeting.pollHistory)) access.meeting.pollHistory = [];
      access.meeting.poll = newPoll;
      access.meeting.pollHistory.push(newPoll);
    });
    res.status(201).json({
      poll: serializePollItem(access.meeting.poll, access.speakerId),
      pollHistory: [...access.meeting.pollHistory].reverse().map(p => serializePollItem(p, access.speakerId)),
    });
  });

  app.post('/api/meetings/:id/polls/vote', (req, res) => {
    const meeting = store.get(req.meetingId);
    if (!meeting || meeting.status !== 'active' || !meeting.poll) {
      return res.status(409).json({ error: 'Tidak ada polling yang sedang berjalan.' });
    }
    const endsAtMs = Date.parse(meeting.poll.endsAt);
    if (!meeting.poll.active || !Number.isFinite(endsAtMs) || Date.now() >= endsAtMs) {
      return res.status(409).json({ error: 'Polling sudah berakhir.' });
    }
    const participant = meeting.participants.get(req.speakerId);
    if (!participant || participant.leftAt) {
      return res.status(403).json({ error: 'Peserta tidak aktif dalam meeting.' });
    }
    const optionIndex = Number(req.body?.optionIndex);
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= meeting.poll.options.length) {
      return res.status(400).json({ error: 'Opsi polling tidak valid.' });
    }
    store.transact(() => {
      if (!meeting.poll.votes) meeting.poll.votes = {};
      meeting.poll.votes[req.speakerId] = optionIndex;
    });
    res.json({
      poll: serializePollItem(meeting.poll, req.speakerId),
      pollHistory: [...(meeting.pollHistory || [])].reverse().map(p => serializePollItem(p, req.speakerId)),
    });
  });

  app.post('/api/meetings/:id/polls/close', (req, res) => {
    const access = requireMeetingManager(req, res, ['host']);
    if (!access) return;
    store.transact(() => {
      if (access.meeting.poll) {
        access.meeting.poll.active = false;
        access.meeting.poll.closedAt = new Date().toISOString();
      }
      access.meeting.poll = null;
    });
    res.json({
      success: true,
      poll: null,
      pollHistory: [...(access.meeting.pollHistory || [])].reverse().map(p => serializePollItem(p, access.speakerId)),
    });
  });

  app.post('/api/meetings/:id/breakout-rooms/close', (req, res) => {
    const access = requireMeetingManager(req, res, ['host']);
    if (!access) return;
    store.transact(() => {
      access.meeting.breakout = null;
    });
    res.json({ success: true, breakout: null });
  });

  app.post('/api/meetings/:id/breakout-rooms/leave', (req, res) => {
    const meeting = store.get(req.meetingId);
    if (!meeting || meeting.status !== 'active') {
      return res.status(404).json({ error: 'Meeting session not found' });
    }
    if (!writable(req, res)) return;
    if (meeting.breakout?.active && req.body?.createdAt && req.body.createdAt !== meeting.breakout.createdAt) {
      return res.status(409).json({ error: 'Sesi ruang kelompok sudah berubah.' });
    }
    if (
      meeting.breakout?.active &&
      meeting.breakout.assignments &&
      Object.prototype.hasOwnProperty.call(meeting.breakout.assignments, req.speakerId)
    ) {
      store.transact(() => {
        delete meeting.breakout.assignments[req.speakerId];
      });
    }
    res.json({ success: true, breakout: meeting.breakout || null });
  });

  app.post('/api/meetings/:id/breakout-rooms/:roomId/token', asyncRoute(async (req, res) => {
    const meeting = store.get(req.meetingId);
    if (!meeting || meeting.status !== 'active' || !meeting.breakout?.active) {
      return res.status(409).json({ error: 'Breakout room sedang tidak aktif.' });
    }
    const targetRoomId = Number(req.params.roomId);
    const room = (meeting.breakout.rooms || []).find(r => r.id === targetRoomId);
    if (!room) {
      return res.status(404).json({ error: 'Breakout room tidak ditemukan.' });
    }
    const participant = meeting.participants.get(req.speakerId);
    if (!participant || participant.leftAt) {
      return res.status(403).json({ error: 'Peserta tidak aktif dalam meeting.' });
    }
    store.transact(() => {
      if (!meeting.breakout.assignments) meeting.breakout.assignments = {};
      meeting.breakout.assignments[req.speakerId] = room.id;
    });
    const at = new AccessToken(config.livekitKey, config.livekitSecret, {
      identity: req.speakerId,
      name: participant.employeeName,
      ttl: '12h',
      metadata: JSON.stringify({
        meetingId: meeting.id,
        breakoutRoomId: room.id,
        employeeId: req.speakerId,
        isGuest: Boolean(participant.isGuest),
      }),
    });
    const grant = {
      room: room.livekitRoom,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: true,
    };
    if (participant.moderatorMuted || !canParticipantScreenShare(meeting, req.speakerId)) {
      grant.canPublishSources = allowedPublishSources(meeting, req.speakerId);
    }
    at.addGrant(grant);
    res.json({ token: await at.toJwt(), room });
  }));

  app.post(
    '/api/meetings/:id/participants/:participantId/mute',
    asyncRoute(async (req, res) => {
      const access = requireMeetingManager(req, res);
      if (!access) return;

      const targetId = req.params.participantId;
      const target = access.meeting.participants.get(targetId);

      if (!target || target.leftAt) {
        return res.status(404).json({
          error: 'Peserta tidak ditemukan atau sudah meninggalkan meeting.',
        });
      }

      if (targetId === req.speakerId) {
        return res.status(400).json({
          error: 'Gunakan kontrol mikrofon sendiri untuk mute diri Anda.',
        });
      }

      if (
        access.role === 'co-host' &&
        (
          targetId === access.meeting.hostId ||
          (access.meeting.coHostIds || []).includes(targetId)
        )
      ) {
        return res.status(403).json({
          error: 'Co-host hanya dapat mute peserta biasa.',
        });
      }

      // Simpan pembatasan terlebih dahulu agar status tetap ada saat reconnect.
      store.setModeratorMute(access.meeting.id, targetId, true);

      try {
        const participants = await roomService.listParticipants(
          access.meeting.livekitRoom
        );

        const liveParticipant = participants.find(
          person => person.identity === targetId
        );

        if (liveParticipant) {
          const currentPermission = liveParticipant.permission || {};

          // Pertahankan izin yang ada, tetapi cabut izin publish mikrofon.
          const allowedSources = allowedPublishSources(access.meeting, targetId);

          await roomService.updateParticipant(
            access.meeting.livekitRoom,
            targetId,
            {
              permission: {
                canSubscribe: currentPermission.canSubscribe ?? true,
                canPublish: currentPermission.canPublish ?? true,
                canPublishData: currentPermission.canPublishData ?? true,
                canPublishSources: allowedSources,
              },
            }
          );

          const audioTracks = (liveParticipant.tracks || []).filter(
            track =>
              (Number(track.type) === 0 ||
                String(track.type).toUpperCase() === 'AUDIO' ||
                Number(track.source) === 2) &&
              !track.muted
          );

          for (const track of audioTracks) {
            await roomService.mutePublishedTrack(
              access.meeting.livekitRoom,
              targetId,
              track.sid,
              true
            );
          }
        }

        return res.json({ success: true, muted: true });
      } catch (error) {
        console.error('Gagal menerapkan pembatasan mikrofon:', error);

        return res.status(502).json({
          error:
            'Status mute sudah tersimpan, tetapi izin LiveKit gagal diperbarui. Periksa koneksi LiveKit.',
        });
      }
    })
  );

  // Peserta meminta izin untuk berbicara.
  app.post(
    '/api/meetings/:id/request-to-speak',
    asyncRoute(async (req, res) => {
      const meeting = store.get(req.meetingId);

      if (!meeting || meeting.status !== 'active') {
        return res.status(409).json({ error: 'Meeting tidak aktif.' });
      }

      const participant = meeting.participants.get(req.speakerId);

      if (!participant || participant.leftAt) {
        return res.status(404).json({ error: 'Peserta tidak ditemukan.' });
      }

      const result = store.requestToSpeak(meeting.id, req.speakerId);

      return res.json({
        success: true,
        speakRequestAt: result.speakRequestAt,
      });
    })
  );

  async function releaseModeratorMute(req, res, { requireSpeakRequest }) {
    const access = requireMeetingManager(req, res);
    if (!access) return;

    const targetId = req.params.participantId;
    const target = access.meeting.participants.get(targetId);

    if (!target || target.leftAt) {
      return res.status(404).json({
        error: 'Peserta tidak ditemukan atau sudah meninggalkan meeting.',
      });
    }

    if (
      access.role === 'co-host' &&
      (
        targetId === access.meeting.hostId ||
        (access.meeting.coHostIds || []).includes(targetId)
      )
    ) {
      return res.status(403).json({
        error: 'Co-host hanya dapat menyetujui peserta biasa.',
      });
    }

    if (requireSpeakRequest) {
      if (!target.moderatorMuted || !target.speakRequestAt) {
        return res.status(409).json({
          error: 'Tidak ada permintaan izin bicara yang menunggu.',
        });
      }
    } else if (!target.moderatorMuted) {
      return res.status(409).json({
        error: 'Peserta tidak sedang dibatasi mikrofonnya.',
      });
    }

    // Hapus pembatasan yang tersimpan.
    store.setModeratorMute(access.meeting.id, targetId, false);

    try {
      const participants = await roomService.listParticipants(
        access.meeting.livekitRoom
      );

      const liveParticipant = participants.find(
        person => person.identity === targetId
      );

      if (liveParticipant) {
        const permission = liveParticipant.permission || {};
        const sources = allowedPublishSources(access.meeting, targetId);

        await roomService.updateParticipant(
          access.meeting.livekitRoom,
          targetId,
          {
            permission: {
              canSubscribe: permission.canSubscribe ?? true,
              canPublish: permission.canPublish ?? true,
              canPublishData: permission.canPublishData ?? true,
              canPublishSources: sources,
            },
          }
        );
      }

      return res.json({
        success: true,
        microphoneRestricted: false,
      // Persetujuan / unmute tidak menyalakan mikrofon secara otomatis.
      });
    } catch (error) {
      console.error('Gagal memperbarui izin bicara:', error);

      return res.status(502).json({
        error: 'Izin bicara tersimpan, tetapi izin LiveKit gagal diperbarui.',
      });
    }
  }

  // Host/co-host menyetujui permintaan bicara.
  app.post(
    '/api/meetings/:id/participants/:participantId/approve-speak',
    asyncRoute(async (req, res) => releaseModeratorMute(req, res, { requireSpeakRequest: true }))
  );

  // Host/co-host membuka kembali izin mikrofon peserta yang sedang di-mute.
  app.post(
    '/api/meetings/:id/participants/:participantId/unmute',
    asyncRoute(async (req, res) => releaseModeratorMute(req, res, { requireSpeakRequest: false }))
  );

  app.delete(
    '/api/meetings/:id/participants/:participantId',
    asyncRoute(async (req, res) => {
      const meeting = store.get(req.meetingId);
      if (!meeting || meeting.status !== 'active') {
        return res.status(404).json({ error: 'Rapat tidak ditemukan atau sudah berakhir.' });
      }
      const isSuperAdmin = Boolean(req.auth?.user?.isSuperAdmin);
      const isHost = meeting.hostId === req.speakerId;
      if (!isSuperAdmin && !isHost) {
        return res.status(403).json({
          error: 'Hanya host atau Super Admin yang dapat mengeluarkan peserta.',
        });
      }

      const targetId = req.params.participantId;
      const target = meeting.participants.get(targetId);

      if (!target || target.leftAt) {
        return res.status(404).json({
          error: 'Peserta tidak ditemukan atau sudah meninggalkan meeting.',
        });
      }

      if (targetId === req.speakerId) {
        return res.status(400).json({
          error: 'Anda tidak dapat mengeluarkan diri sendiri melalui fitur ini.',
        });
      }

      if (
        !isSuperAdmin &&
        (targetId === meeting.hostId ||
          (meeting.coHostIds || []).includes(targetId))
      ) {
        return res.status(403).json({
          error: 'Host hanya dapat mengeluarkan peserta biasa.',
        });
      }

      try {
        await roomService.removeParticipant(
          meeting.livekitRoom,
          targetId
        );
      } catch (err) {
        const msg = String(err?.message || '');
        const code = String(err?.code || '');
        if (!/participant does not exist|room does not exist|not_found|404/i.test(msg + ' ' + code)) {
          throw err;
        }
      }

      store.transact(() => {
        const current = meeting.participants.get(targetId);
        if (current) {
          const nowIso = new Date().toISOString();
          current.leftAt = nowIso;
          current.kickedAt = nowIso;
          current.connected = false;
          if (current.isGuest) delete current.guestSessionHash;
        }
      });

      res.json({ success: true, removed: targetId });
    })
  );

  app.post('/api/meetings/:id/guest-invite', (req, res) => {
    if (!config.authEnabled) return res.status(409).json({ error: 'Aktifkan login sebelum mengundang tamu.' });
    if (!writable(req, res)) return;
    const meeting = store.get(req.meetingId);
    // This endpoint is excluded from guest authorization above.
    store.transact(() => { meeting.guestInviteCode ||= randomBytes(16).toString('base64url'); });
    res.json({ inviteCode: meeting.guestInviteCode, roomCode: meeting.roomCode });
  });
  app.post('/api/meetings/:id/employee-invites',asyncRoute(async(req,res)=>{
    if(!req.auth?.user||req.auth.user.isGuest)return res.status(403).json({error:'Masuk dengan akun karyawan untuk mengundang.'});
    if(!writable(req,res))return;
    const ids=req.body?.employeeIds;
    if(!Array.isArray(ids)||ids.length<1||ids.length>20||ids.some(id=>typeof id!=='string'||!/^BT-\d{4,6}$/.test(id)))return res.status(400).json({error:'Pilih 1–20 NIK karyawan.'});
    const meeting=store.get(req.meetingId);
    for(const id of new Set(ids))await workspace.notify(id,{key:`invitation:${meeting.id}:${id}`,kind:'invitation',roomName:meeting.roomName,meetingId:meeting.id});
    res.json({success:true});
  }));

  app.post('/api/meetings/:id/live-session', asyncRoute(async (req, res) => {
    if (!writable(req, res)) return;
    const { language, model: requestedModel, diarize = false, streamId } = req.body || {};
    if (config.qwen17Only && (requestedModel !== config.sttModel || diarize !== false)) {
      return res.status(400).json({error:'Gunakan Qwen 1.7B tanpa pemisahan pembicara untuk sesi live.'});
    }
    // Native workers retain the original signed WebSocket protocol identifier.
    const model = config.qwen17Only ? QWEN_LIVE_MODEL : requestedModel;
    if (model === QWEN_GGUF_LIVE_MODEL) {
      const capabilities=await qwenGgufLiveCapabilities(config,fetchImpl);
      if (!capabilities.ready || !capabilities.diarization) return res.status(503).json({error:'Q8 dan Nemotron belum siap.'});
      if (!['id','en'].includes(language) || typeof diarize !== 'boolean') return res.status(400).json({error:'Bahasa atau mode Q8 tidak valid.'});
      if (streamId !== undefined && (typeof streamId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(streamId))) return res.status(400).json({error:'Sesi mikrofon tidak valid.'});
      const payload=Buffer.from(JSON.stringify({meetingId:req.meetingId,speakerId:req.speakerId,language,model,diarize,...(streamId?{streamId}:{}),exp:(capabilities.workerTime ?? Math.floor(Date.now()/1000))+60,nonce:randomUUID()})).toString('base64url');
      const signature=createHmac('sha256',config.qwenGgufLiveSecret).update(payload).digest('base64url');
      return res.set('Cache-Control','no-store').json({url:`${config.qwenGgufLiveUrl}?ticket=${payload}.${signature}`});
    }
    if (model === SEA_LIVE_MODEL) {
      if (!config.seaLivePilotEnabled) return res.status(503).json({error:'SEA Live pilot belum diaktifkan. Pilih model lain.'});
      const capabilities = await seaLiveCapabilities(config, fetchImpl);
      if (!capabilities.ready) return res.status(503).json({error:'SEA Live worker belum siap. Pilih model lain.'});
      if (language !== 'id' || typeof diarize !== 'boolean') return res.status(400).json({error:'Mode SEA Live tidak valid; gunakan Bahasa Indonesia.'});
      if (diarize && !capabilities.diarization) return res.status(503).json({error:'Nemotron untuk SEA belum siap. Gunakan mikrofon pribadi atau coba lagi.'});
      if (streamId !== undefined && (typeof streamId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(streamId))) return res.status(400).json({error:'Sesi mikrofon tidak valid.'});
      const payload=Buffer.from(JSON.stringify({meetingId:req.meetingId,speakerId:req.speakerId,language,model,
        diarize,...(streamId?{streamId}:{}),exp:(capabilities.workerTime ?? Math.floor(Date.now()/1000))+60,nonce:randomUUID()})).toString('base64url');
      const signature=createHmac('sha256',config.seaLiveSttSecret).update(payload).digest('base64url');
      return res.set('Cache-Control','no-store').json({url:`${config.seaLiveSttUrl}?ticket=${payload}.${signature}`});
    }
    if (model === MING_LIVE_MODEL) {
      const capabilities = await mingLiveCapabilities(config, fetchImpl);
      if (!capabilities.ready) return res.status(503).json({error:'Ming Live belum tersedia. Pilih model lain.'});
      if (language !== 'en' || diarize !== false) return res.status(400).json({error:'Ming Live hanya mendukung Inggris tanpa diarization.'});
      const payload=Buffer.from(JSON.stringify({meetingId:req.meetingId,speakerId:req.speakerId,language,model,
        diarize:false,exp:(capabilities.workerTime ?? Math.floor(Date.now()/1000))+60,nonce:randomUUID()})).toString('base64url');
      const signature=createHmac('sha256',config.mingLiveSttSecret).update(payload).digest('base64url');
      return res.set('Cache-Control','no-store').json({url:`${config.mingLiveSttUrl}?ticket=${payload}.${signature}`});
    }
    if (model === QWEN_LIVE_MODEL) {
      const capabilities = await qwenLiveCapabilities(config, fetchImpl);
      if (!capabilities.ready || (diarize && !capabilities.diarization)) return res.status(503).json({ error: 'Qwen streaming atau diarization belum siap.' });
      if (!['id','en'].includes(language) || typeof diarize !== 'boolean') return res.status(400).json({ error: 'Bahasa atau mode streaming tidak valid.' });
      if (streamId !== undefined && (typeof streamId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(streamId))) return res.status(400).json({error:'Sesi mikrofon tidak valid.'});
      const payload = Buffer.from(JSON.stringify({ meetingId:req.meetingId,speakerId:req.speakerId,
        language,model,diarize,...(streamId?{streamId}:{}),exp:(capabilities.workerTime ?? Math.floor(Date.now()/1000))+60,nonce:randomUUID() })).toString('base64url');
      const signature = createHmac('sha256',config.qwenLiveSttSecret).update(payload).digest('base64url');
      return res.set('Cache-Control','no-store').json({url:`${config.qwenLiveSttUrl}?ticket=${payload}.${signature}`});
    }
    if (!config.liveSttSecret || !config.liveSttUrl) return res.status(503).json({ error: 'WhisperLiveKit belum dikonfigurasi.' });
    if (!['id', 'en'].includes(language) || model !== 'whisperlivekit-small') return res.status(400).json({ error: 'Bahasa atau model streaming tidak valid.' });
    const payload = Buffer.from(JSON.stringify({ meetingId: req.meetingId, speakerId: req.speakerId,
      language, model, exp: Math.floor(Date.now() / 1000) + 60, nonce: randomUUID() })).toString('base64url');
    const signature = createHmac('sha256', config.liveSttSecret).update(payload).digest('base64url');
    res.set('Cache-Control', 'no-store').json({ url: `${config.liveSttUrl}?ticket=${payload}.${signature}` });
  }));

  app.get('/api/meetings/:id/transcript', (req, res) => {
    // Active clients poll roles here even in silent rooms. The persisted deadline survives restarts.
    const meeting = store.get(req.meetingId);
    const previousHostId = meeting.hostId;
    store.settleHostDisconnect(req.meetingId);
    syncHostPermissions(meeting, previousHostId);
    const currentParticipant = meeting.participants.get(req.speakerId);

    const currentRole = currentParticipant
      ? currentParticipant.employeeId === meeting.hostId
        ? 'host'
        : (meeting.coHostIds || []).includes(currentParticipant.employeeId)
          ? 'co-host'
          : 'participant'
      : 'participant';
    res.json({
      meetingId: meeting.id,
      roomName: meeting.roomName,
      roomCode: meeting.roomCode,
      status: meeting.status,
      startedAt: meeting.createdAt,
      endedAt: meeting.endedAt || null,
      durationSeconds: meeting.durationSeconds ?? null,
      serverNow: new Date().toISOString(),
      kicked: Boolean(currentParticipant?.kickedAt),
      isSummarizing: inFlightSummarize.has(meeting.id),
      hostId: meeting.hostId,
      coHostIds: meeting.coHostIds || [],
      currentRole,
      waitingRoom: Boolean(meeting.waitingRoom),
      screenSharePolicy: meeting.screenSharePolicy || 'all',
      chatDisabled: Boolean(meeting.chatDisabled),
      breakout: meeting.breakout || null,
      poll: serializePollItem(meeting.poll, req.speakerId),
      pollHistory: [...(meeting.pollHistory || [])].reverse().map(p => serializePollItem(p, req.speakerId)),
      waitingUsers: (currentRole === 'host' || currentRole === 'co-host')
        ? (meeting.waitingUsers || []).filter(u => u.status === 'waiting')
        : [],
      recording: meeting.recording || null,
      transcripts: meeting.postMeetingBatch?.status === 'done' ? meeting.postMeetingBatch.transcripts : meeting.transcripts,
      postMeetingBatch: publicBatch(meeting.postMeetingBatch),
      participants: [...meeting.participants.values()].map(publicParticipant),
      summary: meeting.postMeetingBatch?.status === 'done' ? meeting.postMeetingBatch.summary : meeting.summary,
      attendanceFinalization: meeting.attendanceFinalization || null,
      canReconnect: meeting.status === 'active' && !meeting.closingForUploads &&
        Boolean(currentParticipant && !currentParticipant.leftAt && !currentParticipant.kickedAt) &&
        (!meeting.attendanceFinalization || (meeting.attendanceFinalization.reconnectUntil > Date.now() &&
          currentParticipant.reconnectUntil > Date.now())),
      microphoneRestricted: Boolean(
        meeting.participants.get(req.speakerId)?.moderatorMuted
      ),
      speakRequestAt:
        meeting.participants.get(req.speakerId)?.speakRequestAt || null,
      pendingSpeakRequests: [...meeting.participants.values()]
        .filter(
          person =>
            !person.leftAt &&
            person.moderatorMuted &&
            person.speakRequestAt
        )
        .map(person => ({
          identity: person.employeeId,
          name: person.name,
          speakRequestAt: person.speakRequestAt,
        })),
    });
  });

  app.get('/api/meetings/:id/waiting-status', (req, res) => {
    const meeting = store.get(req.params.id);
    if (!meeting || meeting.status !== 'active' || meeting.attendanceFinalization) {
      return res.json({ status: 'ended' });
    }
    const requesterId = (req.auth?.user?.employeeId || String(req.query.employeeId || '')).trim();
    if (!requesterId) {
      return res.status(400).json({ error: 'ID peserta diperlukan.' });
    }
    if (
      requesterId === meeting.hostId
      || (meeting.coHostIds || []).includes(requesterId)
      || (meeting.admittedIds || []).includes(requesterId)
    ) {
      return res.json({ status: 'admitted' });
    }
    const entry = (meeting.waitingUsers || []).find(u => u.id === requesterId);
    if (entry?.status === 'denied') return res.json({ status: 'denied' });
    if (entry?.status === 'waiting') return res.json({ status: 'waiting' });
    return res.json({ status: 'none' });
  });

  app.get('/api/meetings/:id/waiting-events', asyncRoute(async (req, res) => {
    const meeting = store.get(req.params.id);
    const managerToken = typeof req.query.token === 'string' ? req.query.token : '';

    if (managerToken) {
      if (!meeting) return res.status(404).end();
      let claims;
      try { claims = await verifier.verify(managerToken); } catch { return res.status(401).end(); }
      const isManager = claims.sub === meeting.hostId || (meeting.coHostIds || []).includes(claims.sub);
      if (claims.video?.room !== meeting.livekitRoom || !isManager) return res.status(403).end();

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      let listeners = waitingHostStreams.get(meeting.id);
      if (!listeners) {
        listeners = new Set();
        waitingHostStreams.set(meeting.id, listeners);
      }
      listeners.add(res);
      sendSseEvent(res, 'waiting-room', {
        waitingRoom: Boolean(meeting.waitingRoom),
        waitingUsers: (meeting.waitingUsers || []).filter(u => u.status === 'waiting'),
      });
      const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(keepAlive);
        listeners.delete(res);
        if (listeners.size === 0) waitingHostStreams.delete(meeting.id);
      });
      return;
    }

    const requesterId = (req.auth?.user?.employeeId || String(req.query.employeeId || '')).trim();
    if (!requesterId) return res.status(400).end();

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    if (!meeting || meeting.status !== 'active' || meeting.attendanceFinalization) {
      sendSseEvent(res, 'status', { status: 'ended' });
      return res.end();
    }
    if (
      requesterId === meeting.hostId
      || (meeting.coHostIds || []).includes(requesterId)
      || (meeting.admittedIds || []).includes(requesterId)
    ) {
      sendSseEvent(res, 'status', { status: 'admitted' });
      return res.end();
    }
    const entry = (meeting.waitingUsers || []).find(u => u.id === requesterId);
    if (entry?.status === 'denied') {
      sendSseEvent(res, 'status', { status: 'denied' });
      return res.end();
    }

    const key = `${meeting.id}:${requesterId}`;
    let listeners = waitingUserStreams.get(key);
    if (!listeners) {
      listeners = new Set();
      waitingUserStreams.set(key, listeners);
    }
    listeners.add(res);
    sendSseEvent(res, 'status', { status: entry?.status === 'waiting' ? 'waiting' : 'none' });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      listeners.delete(res);
      if (listeners.size === 0) waitingUserStreams.delete(key);
    });
  }));

  app.get('/api/meetings/:id/waiting-room', (req, res) => {
    const meeting = store.get(req.meetingId);
    const isManager = req.speakerId === meeting.hostId || (meeting.coHostIds || []).includes(req.speakerId);
    res.json({
      waitingRoom: Boolean(meeting.waitingRoom),
      waitingUsers: isManager ? (meeting.waitingUsers || []).filter(u => u.status === 'waiting') : [],
    });
  });

  app.post('/api/meetings/:id/waiting-room/:userId/admit', (req, res) => {
    if (!writable(req, res)) return;
    const meeting = store.get(req.meetingId);
    const isManager = req.speakerId === meeting.hostId || (meeting.coHostIds || []).includes(req.speakerId);
    if (!isManager) return res.status(403).json({ error: 'Hanya host atau co-host yang dapat menyetujui peserta.' });
    const targetId = String(req.params.userId || '').trim();
    if (!targetId) return res.status(400).json({ error: 'ID peserta tidak valid.' });
    store.transact(() => {
      if (!Array.isArray(meeting.admittedIds)) meeting.admittedIds = [];
      if (!meeting.admittedIds.includes(targetId)) meeting.admittedIds.push(targetId);
      if (Array.isArray(meeting.waitingUsers)) {
        const entry = meeting.waitingUsers.find(u => u.id === targetId);
        if (entry) entry.status = 'admitted';
      }
    });
    notifyWaitingUser(req.meetingId, targetId, { status: 'admitted' });
    notifyWaitingHosts(req.meetingId);
    res.json({
      ok: true,
      waitingUsers: (meeting.waitingUsers || []).filter(u => u.status === 'waiting'),
    });
  });

  app.post('/api/meetings/:id/waiting-room/:userId/deny', (req, res) => {
    if (!writable(req, res)) return;
    const meeting = store.get(req.meetingId);
    const isManager = req.speakerId === meeting.hostId || (meeting.coHostIds || []).includes(req.speakerId);
    if (!isManager) return res.status(403).json({ error: 'Hanya host atau co-host yang dapat menolak peserta.' });
    const targetId = String(req.params.userId || '').trim();
    if (!targetId) return res.status(400).json({ error: 'ID peserta tidak valid.' });
    store.transact(() => {
      if (Array.isArray(meeting.admittedIds)) {
        meeting.admittedIds = meeting.admittedIds.filter(id => id !== targetId);
      }
      if (Array.isArray(meeting.waitingUsers)) {
        const entry = meeting.waitingUsers.find(u => u.id === targetId);
        if (entry) entry.status = 'denied';
      }
    });
    notifyWaitingUser(req.meetingId, targetId, { status: 'denied' });
    notifyWaitingHosts(req.meetingId);
    res.json({
      ok: true,
      waitingUsers: (meeting.waitingUsers || []).filter(u => u.status === 'waiting'),
    });
  });

  app.post('/api/meetings/:id/speaker-name', asyncRoute(async (req,res)=>{
    if (!writable(req,res)) return;
    const meeting=store.get(req.meetingId);
    if (inFlightSummarize.has(meeting.id)) return res.status(409).json({error:'Tunggu proses notulen selesai sebelum mengganti nama.'});
    const {sourceId,sessionId,speaker,name}=req.body || {};
    if (![sourceId,sessionId,speaker].every(value=>typeof value==='string' && value.length>0 && value.length<=100)
      || typeof name!=='string' || name.length>80 || /[\u0000-\u001f\u007f]/.test(name)) return res.status(400).json({error:'Nama pembicara tidak valid (maksimal 80 karakter).'});
    const manager=req.speakerId===meeting.hostId || (meeting.coHostIds || []).includes(req.speakerId);
    if (req.speakerId!==sourceId && !manager) return res.status(403).json({error:'Hanya pemilik mikrofon atau host yang dapat mengubah nama pembicara.'});
    const key=speakerAliasKey({sourceId,sessionId,speaker});
    const matches=entry=>[QWEN_LIVE_MODEL,QWEN_GGUF_LIVE_MODEL,SEA_LIVE_MODEL].includes(entry.sttModel) && entry.segments?.some(segment=>speakerAliasKey(segment)===key && segment.attribution==='assigned');
    if (!meeting.transcripts.some(matches)) return res.status(404).json({error:'Pembicara yang dapat diberi nama tidak ditemukan.'});
    const updatedEntries=store.transact(()=>{
      meeting.speakerAliases ||= {};
      if (name.trim()) meeting.speakerAliases[key]=name.trim();else delete meeting.speakerAliases[key];
      meeting.summary=null;
      return meeting.transcripts.filter(matches).map(entry=>{
        entry.segments=entry.segments.map(segment=>{
          if (speakerAliasKey(segment)!==key) return segment;
          const next={...segment};delete next.speakerName;
          return name.trim()?{...next,speakerName:name.trim()}:next;
        });
        entry.revision=(entry.revision || 0)+1;
        return entry;
      });
    });
    await saveTranscripts(meeting.id,meeting.roomName,meeting.transcripts);
    res.json({success:true,transcripts:meeting.transcripts,updatedEntries});
  }));

  app.post('/api/meetings/:id/transcript', (req, res) => {
    const isStreamingFinal = Boolean(req.body?.sttModel || req.body?.final !== undefined);
    if (isStreamingFinal && config.qwen17Only && req.body?.sttModel !== config.sttModel) {
      return res.status(400).json({ error: 'Model transkripsi server tidak sesuai konfigurasi.' });
    }
    if (['qwen3-asr-1.7b-live', QWEN_LIVE_MODEL, QWEN_GGUF_LIVE_MODEL, MING_LIVE_MODEL, SEA_LIVE_MODEL].includes(req.body?.sttModel)) {
      let final;
      try {
        final = validateLiveFinal(req.body.final,req.speakerId);
        if (req.body.sttModel === QWEN_GGUF_LIVE_MODEL && !ggufSessionDiarized(req.body.final,config,req.meetingId,req.speakerId)) {
          if (req.body.final.attribution !== 'unknown') throw Error('Q8 personal mode cannot assign acoustic speakers');
          final.segments=final.segments.map(segment=>({...segment,speaker:'Peserta',attribution:'participant'}));
        }
        if (req.body.sttModel === MING_LIVE_MODEL && req.body.final.attribution !== 'unknown') throw new Error('Selected model diarization unavailable');
        if (req.body.sttModel === SEA_LIVE_MODEL && !seaSessionDiarized(req.body.final,config,req.meetingId,req.speakerId)) {
          if (req.body.final.attribution !== 'unknown') throw Error('SEA personal mode cannot assign acoustic speakers');
          final.segments = final.segments.map(segment => ({ ...segment, speaker:'Peserta', attribution:'participant' }));
        }
      }
      catch { return res.status(400).json({error:'Segmen streaming tidak valid.'}); }
      if ([QWEN_LIVE_MODEL,QWEN_GGUF_LIVE_MODEL,SEA_LIVE_MODEL].includes(req.body.sttModel)) final.segments=applySpeakerAliases(store.get(req.meetingId),final.segments);
      final.text = normalizeTranscriptText(final.text);
      final.segments = final.segments.map(segment => ({ ...segment, text: normalizeTranscriptText(segment.text) }));
      const existing = store.findEntry(store.get(req.meetingId),req.speakerId,final.requestId);
      if (existing) return res.json({success:true,entry:existing});
      if (!writable(req,res)) return;
      const entry = store.append(req.meetingId,req.speakerId,final.text,final.requestId,final.segments,req.body.sttModel);
      return res.json({success:true,entry});
    }
    const { text, requestId = randomUUID() } = req.body || {};
    if (!nonEmpty(text, 10000) || !requestIdValid(requestId)) return res.status(400).json({ error: 'Non-empty text and a valid requestId are required' });
    const cleanText = normalizeTranscriptText(text);
    const previous = store.findEntry(store.get(req.meetingId), req.speakerId, requestId);
    if (previous) return res.json({ success: true, entry: previous });
    if (!writable(req, res)) return;
    res.json({ success: true, entry: store.append(req.meetingId, req.speakerId, cleanText, requestId) });
  });

  app.post('/api/meetings/:id/presence', (req, res) => {
    if (typeof req.body?.connected !== 'boolean') return res.status(400).json({ error: 'connected must be boolean' });
    if (!writable(req, res)) return;
    res.json({ participant: publicParticipant(store.presence(req.meetingId, req.speakerId, req.body.connected)) });
  });

  app.post('/api/meetings/:id/recording/start', asyncRoute(async (req, res) => {
    if (!requireMeetingManager(req, res)) return;
    const meeting = store.get(req.meetingId);
    const batchRequested = req.body?.postMeetingBatch === true;
    if (batchRequested && (req.speakerId !== meeting.hostId || !postMeetingBatch.configured)) return res.status(503).json({ error: 'Batch Qwen hanya dapat diaktifkan host setelah worker dan folder rekaman dikonfigurasi.' });
    if (batchRequested && ((meeting.recordingRuns || 0) > 0 || !['id', 'en'].includes(req.body?.language || 'id'))) return res.status(400).json({ error: 'Batch memerlukan satu rekaman utuh dan bahasa id/en. Mulai dari rapat baru.' });

    if (meeting.status !== 'active') {
      return res.status(409).json({ error: 'Rapat sudah selesai.' });
    }

    if (meeting.recording?.status === 'active') {
      return res.status(409).json({
        error: 'Rekaman sudah berjalan.',
        recording: meeting.recording,
      });
    }

    const audioOnly = batchRequested;
    const egressTarget = await storage.egress.buildEgressOutput(meeting, { audioOnly });

    const result = await egressClient.startRoomCompositeEgress(
      meeting.livekitRoom,
      egressTarget.output,
      // Empty layout skips the default template's screen-share focus switch.
      // Explicit grid keeps camera tiles equal and promotes screen sharing.
      audioOnly ? { audioOnly: true, ...(config.qwenBatchEgressMode === 'sdk' ? {} : { layout: 'grid' }) } : { layout: 'grid' },
    );

    const recording = {
      egressId: result.egressId,
      audioOnly,
      status: 'active',
      startedAt: new Date().toISOString(),
      stoppedAt: null,
      filepath: egressTarget.filepath,
      storageProvider: egressTarget.storageProvider,
      bucket: egressTarget.bucket,
      objectKey: egressTarget.objectKey,
    };

    store.transact(() => {
      store.get(req.meetingId).recording = recording;
      store.get(req.meetingId).recordingRuns = (store.get(req.meetingId).recordingRuns || 0) + 1;
      if (batchRequested) store.get(req.meetingId).postMeetingBatchRequested = { language: req.body?.language || 'id' };
    });
    await storage.egress.recordStarted(meeting, recording);

    res.json({
      success: true,
      recording,
    });
  }));

  app.post('/api/meetings/:id/leave', asyncRoute(async (req, res) => {
    const beforeLeave = store.get(req.meetingId);
    const activeBreakoutRooms = (beforeLeave?.breakout?.rooms || []).map(r => r.livekitRoom).filter(Boolean);
    const previousHostId = beforeLeave?.hostId;
    const updated = store.leave(req.meetingId, req.speakerId, req.body?.endMeeting);
    syncHostPermissions(updated, previousHostId);

    if (updated.status === 'ended') {
      if (updated.scheduleId) {
        await completeSchedule(updated.scheduleId).catch(err => {
          console.warn('[SCHEDULE] Could not mark schedule ended:', err?.message || err);
        });
      }
      if (typeof roomService.deleteRoom === 'function') {
        const roomsToClose = [updated.livekitRoom, ...activeBreakoutRooms].filter(Boolean);
        await Promise.allSettled(
          roomsToClose.map(lkRoom =>
            roomService.deleteRoom(lkRoom).catch(err => {
              console.warn(`[LIVEKIT] Could not delete room ${lkRoom}:`, err?.message || err);
            })
          )
        );
      }
    }

    if (
      updated.status === 'ended' &&
      updated.recording?.egressId &&
      updated.recording.status === 'active'
    ) {
      try {
        await egressClient.stopEgress(updated.recording.egressId);

        store.transact(() => {
          const meeting = store.get(req.meetingId);

          if (meeting.recording?.status === 'active') {
            meeting.recording = {
              ...meeting.recording,
              status: 'stopped',
              stoppedAt: new Date().toISOString(),
            };
          }
        });
      } catch (recordingError) {
        console.warn(
          '[RECORDING] Could not stop Egress:',
          recordingError.message,
        );
      }
    }

    postMeetingBatch.schedule(updated.id);
    try {
      await saveMeeting(updated);
      await saveAttendees(updated.id, [...updated.participants.values()]);

      if (updated.transcripts?.length) {
        await saveTranscripts(updated.id, updated.roomName, updated.transcripts);
      }
    } catch (dbErr) {
      console.warn('[DB] Could not update leave status in database:', dbErr.message);
    }

    res.json({
      success: true,
      status: updated.status,
      recording: store.get(req.meetingId).recording,
    });
  }));

  app.post('/api/meetings/:id/recording/stop', asyncRoute(async (req, res) => {
    if (!requireMeetingManager(req, res)) return;
    const meeting = store.get(req.meetingId);
    const recording = meeting.recording;

    if (!recording?.egressId || recording.status !== 'active') {
      return res.json({
        success: true,
        alreadyStopped: true,
        recording: recording || { status: 'stopped' },
      });
    }

    try {
      await egressClient.stopEgress(recording.egressId);
    } catch (egressErr) {
      console.warn('[RECORDING] stopEgress note:', egressErr.message);
      return res.status(502).json({
        error: 'Belum dapat menghentikan rekaman. Coba lagi; rekaman mungkin masih berjalan.',
        recording,
      });
    }

    const stoppedAt = new Date().toISOString();

    store.transact(() => {
      store.get(req.meetingId).recording = {
        ...recording,
        status: 'stopped',
        stoppedAt,
      };
    });

    res.json({
      success: true,
      recording: store.get(req.meetingId).recording,
    });
  }));

  function archiveAllowed(req, attendees, meeting, archive) {
    return !config.authEnabled || canReadSummary(req.auth?.user, attendees, meeting, archive);
  }

  function denyArchive(res) {
    return res.status(403).json({ code: 'SUMMARY_ACCESS_DENIED', error: 'Anda tidak memiliki akses ke notulen rapat ini.' });
  }

  async function recordingAllowed(req, meeting) {
    if (archiveAllowed(req, [], meeting)) return true;
    const archive = await getArchiveAccess(req.params.id, req.auth?.user?.employeeId);
    return archiveAllowed(req, archive ? [archive] : [], meeting, archive);
  }

  app.get('/api/meetings/:id/recording', asyncRoute(async (req, res) => {
    if (req.auth?.user?.isGuest) {
      return res.status(403).json({ error: 'Tamu tidak diizinkan mengakses rekaman rapat.' });
    }
    const storeMeeting = store.get(req.params.id);
    if (!await recordingAllowed(req, storeMeeting)) return denyArchive(res);
    const rec = await getMeetingRecordingInfo(req.params.id, storeMeeting);
    res.json({
      success: true,
      meetingId: req.params.id,
      hasRecording: rec.hasRecording,
      recordingSize: rec.fileSize || null,
      fileName: rec.fileName || null,
      storageProvider: rec.provider || null,
    });
  }));

  app.get('/api/meetings/:id/recording/download', asyncRoute(async (req, res) => {
    if (req.auth?.user?.isGuest) {
      return res.status(403).json({ error: 'Tamu tidak diizinkan mengunduh rekaman rapat.' });
    }
    const storeMeeting = store.get(req.params.id);
    if (!await recordingAllowed(req, storeMeeting)) return denyArchive(res);
    await storage.egress.sendDownload(req.params.id, storeMeeting, req, res);
  }));

  const meetingFilesDir = config.meetingFilesDir || join(dirname(config.recordingUploadDir), 'meeting-files');
  const meetingFileUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => mkdir(meetingFilesDir, { recursive: true })
        .then(() => cb(null, meetingFilesDir), cb),
      filename: (_req, file, cb) => {
        const safeExt = extname(basename(file.originalname || '')).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
        cb(null, `${randomUUID()}${safeExt}`);
      },
    }),
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5 },
  });

  const receiveMeetingFile = (req, res, next) => meetingFileUpload.single('file')(req, res, error => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      error.status = tooLarge ? 413 : 400;
      error.message = tooLarge ? 'Ukuran file melebihi batas 10 MB.' : 'Upload file tidak valid.';
    }
    next(error);
  });

  async function authorizeMeetingFileRead(req, res) {
    if (!config.authEnabled) return true;
    if (req.auth?.user && !req.auth.user.isGuest) return true;
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const meeting = store.get(req.params.id);
    if (!token || !meeting) {
      res.status(401).json({ error: 'Autentikasi diperlukan untuk mengakses file rapat.' });
      return false;
    }
    try {
      const claims = await verifier.verify(token);
      if (claims.video?.room !== meeting.livekitRoom || !claims.video?.roomJoin || !meeting.participants.has(claims.sub)) {
        res.status(403).json({ error: 'Tidak memiliki akses ke file rapat ini.' });
        return false;
      }
      return true;
    } catch {
      res.status(401).json({ error: 'Token rapat tidak valid atau kedaluwarsa.' });
      return false;
    }
  }

  app.get('/api/meetings/:id/files', asyncRoute(async (req, res) => {
    if (!(await authorizeMeetingFileRead(req, res))) return;
    const meeting = store.get(req.params.id);
    const dbFiles = await listMeetingFiles(req.params.id);
    const memoryFiles = (meeting?.files || []).map(({ storagePath: _s, ...pub }) => pub);
    const byId = new Map();
    for (const file of [...dbFiles, ...memoryFiles]) byId.set(file.id, file);
    const files = [...byId.values()].sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''));
    res.json({ files });
  }));

  app.post('/api/meetings/:id/files', receiveMeetingFile, asyncRoute(async (req, res) => {
    if (!writable(req, res)) return;
    const meeting = store.get(req.meetingId);
    const isManager = req.speakerId === meeting.hostId || (meeting.coHostIds || []).includes(req.speakerId);
    if (meeting.chatDisabled && !isManager) {
      return res.status(403).json({ error: 'Chat dan pengiriman file dinonaktifkan oleh host.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Pilih file untuk dikirim.' });
    const participant = meeting.participants.get(req.speakerId);
    const uploaderName = participant?.employeeName || req.auth?.user?.name || req.speakerId;
    const rawName = basename(req.file.originalname || 'file').trim() || 'file';
    const fileRecord = {
      id: randomUUID(),
      meetingId: req.meetingId,
      uploaderId: req.speakerId,
      uploaderName,
      originalFilename: rawName.slice(0, 255),
      mimeType: req.file.mimetype || 'application/octet-stream',
      fileSize: req.file.size,
      storagePath: req.file.path,
      createdAt: new Date().toISOString(),
    };
    if (!Array.isArray(meeting.files)) meeting.files = [];
    meeting.files.push(fileRecord);
    await saveMeetingFile(fileRecord);
    const { storagePath: _s, ...publicFile } = fileRecord;
    res.status(201).json({ file: publicFile });
  }));

  app.get('/api/meetings/:id/files/:fileId/download', asyncRoute(async (req, res) => {
    if (!(await authorizeMeetingFileRead(req, res))) return;
    const meeting = store.get(req.params.id);
    const fromDb = await getMeetingFile(req.params.id, req.params.fileId);
    const fromMemory = (meeting?.files || []).find(f => f.id === req.params.fileId) || null;
    const file = fromDb || fromMemory;
    if (!file || !file.storagePath || !existsSync(file.storagePath)) {
      return res.status(404).json({ error: 'Berkas tidak ditemukan.' });
    }
    res.download(file.storagePath, file.originalFilename, (err) => {
      if (err && !res.headersSent) {
        console.warn('[MEETING_FILE] Download error:', err.message);
        res.status(500).json({ error: 'Gagal mengunduh berkas.' });
      }
    });
  }));

  app.post('/api/meetings/:id/audio', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '5mb' }), asyncRoute(async (req, res) => {
    const requestId = req.get('X-Request-Id');
    const language = req.get('X-Speech-Language') || 'id';
    const model = req.get('X-Speech-Model') || config.sttModel;
    const diarizeHeader = req.get('X-Speech-Diarize');
    const diarize = diarizeHeader !== undefined ? diarizeHeader === 'true' : (model !== QWEN_STT_MODEL && model !== 'qwen3-asr-0.6b-gguf-q8' && config.sttDiarization);
    if (!requestIdValid(requestId) || !['id', 'en'].includes(language) || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Audio, a request ID and language id/en are required' });
    const previous = store.findEntry(store.get(req.meetingId), req.speakerId, requestId);
    if (previous) return res.json({ success: true, entry: previous, text: previous.text });
    if (store.hasEmptyAudioRequest(req.meetingId, req.speakerId, requestId)) return res.json({ success: true, text: '', entry: null });
    const allowedModels = availableSttModels(config);
    if (model && !allowedModels.includes(model)) return res.status(400).json({ error: 'Model transkripsi tidak tersedia di server' });
    if (!writable(req, res)) return;
    const key = `${req.meetingId}:${req.speakerId}:${requestId}`;
    if (!inFlightAudio.has(key)) {
      const work = (async () => {
        // Buffer meeting audio chunk immediately for post-meeting batch diarization
        if (!meetingAudios.has(req.meetingId)) meetingAudios.set(req.meetingId, []);
        const meetingChunks = meetingAudios.get(req.meetingId);
        if (meetingChunks.length < 200) {
          meetingChunks.push({ buffer: req.body, mimeType: req.get('Content-Type') || 'audio/webm', speakerId: req.speakerId });
        }

        const { text, segments } = await transcribeAudio(req.body, req.get('Content-Type') || '', language, { ...config, sttModel: model, sttDiarization: diarize }, fetchImpl);
        const meeting = store.get(req.meetingId);
        if (meeting.status !== 'active' || meeting.participants.get(req.speakerId).leftAt) throw new ServiceError('Rapat telah berakhir sebelum audio dapat disimpan.', 409);
        if (!text) store.saveEmptyAudioRequest(req.meetingId, req.speakerId, requestId);
        return { success: true, text, entry: text ? store.append(req.meetingId, req.speakerId, text, requestId, segments, model) : null };
      })();
      inFlightAudio.set(key, work);
    }
    const work = inFlightAudio.get(key);
    try { res.json(await work); } finally { if (inFlightAudio.get(key) === work) inFlightAudio.delete(key); }
  }));

  async function summarizeMeeting(id) {
    const meeting = store.get(id);
    
    if (
      meeting.summary?.summaryVersion === SUMMARY_VERSION &&
      meeting.summary.transcriptCount === meeting.transcripts.length &&
      meeting.summary.transcriptDigest === summaryTranscriptDigest(meeting)
    ) {
      try {
        mcpReview.register(meeting, meeting.summary);
      } catch (error) {
        console.warn('[ITPROJECT] Retry sinkronisasi gagal:', {
          meetingId: meeting.id,
          message: error.message,
        });
      }

      return meeting.summary;
    }
    if (!inFlightSummarize.has(id)) {
      const task = (async () => {
        for (let snapshotAttempt = 0; snapshotAttempt < 2; snapshotAttempt++) {
          const snapshot = structuredClone(store.get(id));
          const transcriptDigest = summaryTranscriptDigest(snapshot);
          const summary = { ...await summarize(snapshot, config, fetchImpl), transcriptDigest, transcriptCount: snapshot.transcripts.length, generatedAt: new Date().toISOString() };
          const current = store.get(id);
          if (!current || summaryTranscriptDigest(current) !== transcriptDigest) {
            if (current && snapshotAttempt === 0) continue;
            throw new ServiceError('Transkrip masih berubah saat notulen dibuat. Tunggu ucapan terakhir selesai lalu coba kembali.', 409);
          }
          if (current) {
            store.transact(() => {
              store.get(id).summary = summary;
            });
          }

          // Persist to PostgreSQL database
          try {
            await saveMeeting(snapshot);
            await saveTranscripts(snapshot.id, snapshot.roomName, snapshot.transcripts);
            await saveAttendees(snapshot.id, [...snapshot.participants.values()]);
            const dbSummary = await saveMeetingSummary(snapshot.id, snapshot.roomName, summary);
            if (dbSummary) summary.dbSummaryId = dbSummary.id;
          } catch (dbErr) {
            console.warn('[DB] Could not persist meeting to database:', dbErr.message);
          }
          try {
            mcpReview.register(store.get(snapshot.id), summary);
          } catch (error) {
            // Jangan gagalkan ringkasan rapat jika IT Project sedang tidak tersedia.
            console.warn('[ITPROJECT] Sinkronisasi action items dilewati:', {
              meetingId: snapshot.id,
              message: error.message,
            });
          }

          // Trigger outbound webhook if configured
          if (config.outboundWebhookUrl) {
            dispatchOutboundWebhook(config.outboundWebhookUrl, {
              event: 'meeting.summary.created',
              meetingId: snapshot.id,
              roomName: snapshot.roomName,
              summary,
              transcriptsCount: snapshot.transcripts.length,
              attendees: [...snapshot.participants.values()].map(publicParticipant),
              timestamp: new Date().toISOString(),
            });
          }

          return summary;
        }
      })();
      inFlightSummarize.set(id, task);
    }

    const task = inFlightSummarize.get(id);
    try { return await task; }
    finally { if (inFlightSummarize.get(id) === task) inFlightSummarize.delete(id); }
  }

  const attendanceFinalizer = createAttendanceFinalizer({
    store,
    pendingAudio: id => [...inFlightAudio].filter(([key]) => key.startsWith(`${id}:`)).map(([, work]) => work),
    persist: async meeting => {
      postMeetingBatch.schedule(meeting.id);
      await saveMeeting(meeting);
      await saveAttendees(meeting.id, [...meeting.participants.values()]);
      if (meeting.transcripts.length) await saveTranscripts(meeting.id, meeting.roomName, meeting.transcripts);
    },
    summarize: summarizeMeeting,
  });

  app.get('/api/meetings/:id/post-meeting-batch', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ configured: postMeetingBatch.configured, requested: Boolean(store.get(req.meetingId).postMeetingBatchRequested), job: publicBatch(store.get(req.meetingId).postMeetingBatch) });
  });
  app.post('/api/meetings/:id/post-meeting-batch', asyncRoute(async (req, res) => {
    const meeting = store.get(req.meetingId);
    if (req.speakerId !== meeting.hostId || req.auth?.user?.isGuest) return res.status(403).json({ error: 'Hanya host rapat yang dapat memulai batch Qwen.' });
    if (inFlightSummarize.has(meeting.id)) return res.status(409).json({ error: 'Tunggu pembuatan notulen live selesai sebelum memulai batch.' });
    const job = await postMeetingBatch.start(meeting.id, req.body?.language || 'id');
    res.status(job.status === 'done' ? 200 : 202).json({ job: publicBatch(job) });
  }));

  app.post('/api/meetings/:id/batch-diarize', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '50mb' }), asyncRoute(async (req, res) => {
    const meeting = store.get(req.meetingId);
    if (!meeting) return res.status(404).json({ error: 'Rapat tidak ditemukan.' });
    const hasLive = () => meeting.transcripts.some(entry => [QWEN_LIVE_MODEL,'qwen3-asr-1.7b-live',QWEN_GGUF_LIVE_MODEL,MING_LIVE_MODEL,SEA_LIVE_MODEL].includes(entry.sttModel));
    if (hasLive()) return res.status(409).json({ error: 'Transkrip live tidak dapat diganti dengan batch audio yang hanya memuat sebagian rapat.' });

    let audioBuffers = [];
    let mimeType = 'audio/webm';

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      audioBuffers = req.body;
      mimeType = req.get('Content-Type') || 'audio/wav';
    } else {
      const stored = meetingAudios.get(req.meetingId) || [];
      if (!stored.length) {
        return res.status(400).json({ error: 'Tidak ada rekaman audio pertemuan yang tersimpan untuk diarisasi.' });
      }
      audioBuffers = stored.map(s => s.buffer);
      mimeType = stored[0]?.mimeType || 'audio/webm';
    }

    const language = req.get('X-Speech-Language') || 'id';

    const result = await batchDiarizeAudio(audioBuffers, mimeType, language, config, fetchImpl);
    if (hasLive()) return res.status(409).json({ error: 'Transkrip Qwen Live masuk saat batch berjalan; transkrip rapat dipertahankan.' });
    if (!result.segments?.length) {
      return res.status(422).json({ error: 'Diarisasi pasca-rapat tidak menghasilkan segmen ucapan.' });
    }

    const host = meeting.participants.get(meeting.hostId) || { employeeName: 'Ruang Rapat' };
    const newTranscripts = result.segments.map(seg => ({
      id: randomUUID(),
      speakerId: req.speakerId || meeting.hostId,
      speakerName: host.employeeName,
      text: seg.text,
      timestamp: new Date(Date.now() - Math.max(0, (result.duration - seg.start) * 1000)).toISOString(),
      segments: [{ speaker: seg.speaker, text: seg.text, start: seg.start, end: seg.end }],
      sttModel: 'nemotron-batch-diarization',
    }));

    store.transact(() => {
      meeting.transcripts = newTranscripts;
      meeting.summary = null;
    });

    try {
      await saveTranscripts(meeting.id, meeting.roomName, newTranscripts);
    } catch (dbErr) {
      console.warn('[DB] Could not update transcripts after batch diarization:', dbErr.message);
    }

    res.json({
      success: true,
      transcripts: newTranscripts,
      speakerCount: result.speakerCount,
      speakers: result.speakers,
      duration: result.duration,
    });
  }));

  app.post('/api/audio/batch-diarize', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '50mb' }), asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ error: 'File audio diperlukan untuk batch diarization.' });
    }
    const mimeType = req.get('Content-Type') || 'audio/wav';
    const language = req.get('X-Speech-Language') || 'id';
    const roomName = req.get('X-Room-Name') || `batch-${Date.now().toString(36)}`;

    const result = await batchDiarizeAudio(req.body, mimeType, language, config, fetchImpl);

    const participant = {
      employeeId: 'BT-BATCH',
      employeeName: 'Audio Ingestion',
      department: 'Engineering',
      joinedAt: new Date().toISOString(),
      connected: false,
    };
    const joinResult = store.join(roomName, participant);
    const meeting = store.get(joinResult.meeting.id);

    const transcripts = result.segments.map(seg => ({
      id: randomUUID(),
      speakerId: 'BT-BATCH',
      speakerName: 'Audio Ingestion',
      text: seg.text,
      timestamp: new Date(Date.now() - Math.max(0, (result.duration - seg.start) * 1000)).toISOString(),
      segments: [{ speaker: seg.speaker, text: seg.text, start: seg.start, end: seg.end }],
      sttModel: 'nemotron-batch-diarization',
    }));

    store.transact(() => {
      meeting.transcripts = transcripts;
    });

    const summary = await summarizeMeeting(meeting.id);

    res.json({
      success: true,
      meetingId: meeting.id,
      roomName: meeting.roomName,
      transcripts,
      summary,
      speakerCount: result.speakerCount,
      speakers: result.speakers,
      duration: result.duration,
    });
  }));

  app.post('/api/meetings/:id/summarize', asyncRoute(async (req, res) => {
    const meeting = store.get(req.meetingId);
    if (meeting.postMeetingBatch?.status === 'done') return res.json({ success: true,
      summary: meeting.postMeetingBatch.summary, transcripts: meeting.postMeetingBatch.transcripts, meetingStatus: meeting.status });
    const shouldBatch = req.query.batchDiarize === 'true' || req.body?.batchDiarize === true;
    const hasLive = () => meeting.transcripts.some(entry => [QWEN_LIVE_MODEL,'qwen3-asr-1.7b-live',QWEN_GGUF_LIVE_MODEL,MING_LIVE_MODEL,SEA_LIVE_MODEL].includes(entry.sttModel));

    if (shouldBatch && !hasLive() && meetingAudios.get(req.meetingId)?.length) {
      try {
        const stored = meetingAudios.get(req.meetingId);
        const language = req.get('X-Speech-Language') || 'id';
        const batchResult = await batchDiarizeAudio(stored.map(s => s.buffer), stored[0]?.mimeType || 'audio/webm', language, config, fetchImpl);
        if (batchResult.segments?.length && !hasLive()) {
          const host = meeting.participants.get(meeting.hostId) || { employeeName: 'Ruang Rapat' };
          const newTranscripts = batchResult.segments.map(seg => ({
            id: randomUUID(),
            speakerId: req.speakerId || meeting.hostId,
            speakerName: host.employeeName,
            text: seg.text,
            timestamp: new Date(Date.now() - Math.max(0, (batchResult.duration - seg.start) * 1000)).toISOString(),
            segments: [{ speaker: seg.speaker, text: seg.text, start: seg.start, end: seg.end }],
            sttModel: 'nemotron-batch-diarization',
          }));
          store.transact(() => {
            meeting.transcripts = newTranscripts;
            meeting.summary = null;
          });
          try { await saveTranscripts(meeting.id, meeting.roomName, newTranscripts); } catch (e) {}
        }
      } catch (batchErr) {
        console.warn('[Batch Diarize in Summarize Warning]', batchErr.message);
      }
    }

    if (!meeting.transcripts.length) return res.status(400).json({ code: 'NO_SPEECH', error: 'No saved speech to summarize. Speak or add text first.' });
    const summary = await summarizeMeeting(req.meetingId);
    if (store.get(req.meetingId).attendanceFinalization?.status === 'failed') store.transact(() => {
      const final = store.get(req.meetingId).attendanceFinalization;
      final.status = 'complete'; final.error = null;
    });
    const rec = await getMeetingRecordingInfo(req.meetingId, store.get(req.meetingId));
    res.json({
      success: true,
      summary,
      meetingStatus: store.get(req.meetingId).status,
      transcripts: store.get(req.meetingId).transcripts,
      hasRecording: rec.hasRecording,
      recordingSize: rec.fileSize || null,
    });
  }));

  // Persisted summaries and details from PostgreSQL + in-memory store
  app.get('/api/meetings/db-summaries', asyncRoute(async (req, res) => {
    const limit = parseInt(req.query.limit, 10) || 20;
    res.set('Cache-Control', 'private, no-store');
    const summaries = await getMeetingSummaries(limit);
    const visibleSummaries = summaries.flatMap(row => {
      const { attendees, ...summary } = row;
      if (!config.authEnabled) return [summary];
      const user = req.auth?.user;
      const meeting = store.get(row.meeting_id);
      if (!canReadSummary(user, attendees, meeting, row)) return [];
      const personalScope = !(user?.isOperationsAdmin || user?.isSuperAdmin) ||
        inPersonalScope(user, attendees, meeting, row);
      return [{ ...summary, personalScope }];
    });

    const enrichedSummaries = await Promise.all(visibleSummaries.map(async s => {
      const rec = await getMeetingRecordingInfo(s.meeting_id, store.get(s.meeting_id));
      return {
        ...s,
        hasRecording: rec.hasRecording,
        recordingSize: rec.fileSize || null,
      };
    }));

    const inProgress = [];
    if (store && store.meetings) {
      for (const [id, meeting] of store.meetings.entries()) {
        if (inFlightSummarize.has(id)) {
          if (!archiveAllowed(req, [], meeting)) continue;
          const rec = await getMeetingRecordingInfo(id, meeting);
          inProgress.push({
            meetingId: id,
            roomName: meeting.roomName,
            status: 'summarizing',
            transcriptCount: meeting.transcripts.length,
            participants: [...meeting.participants.values()].map(publicParticipant),
            createdAt: meeting.createdAt,
            hasRecording: rec.hasRecording,
            recordingSize: rec.fileSize || null,
          });
        }
      }
    }

    res.json({
      success: true,
      count: enrichedSummaries.length,
      databaseConnected: isDbConnected(),
      inProgress,
      summaries: enrichedSummaries,
    });
  }));

  app.get('/api/meetings/db-details/:meetingId', asyncRoute(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const details = await getMeetingDetails(req.params.meetingId);
    const storeMeeting = store.get(req.params.meetingId);
    if ((details || storeMeeting) && !archiveAllowed(req, details?.attendees, storeMeeting, details?.meeting)) {
      return denyArchive(res);
    }
    const rec = await getMeetingRecordingInfo(req.params.meetingId, storeMeeting);

    if (!details) {
      if (storeMeeting) {
        return res.json({
          success: true,
          meeting: {
            id: storeMeeting.id,
            room_name: storeMeeting.roomName,
            status: storeMeeting.status,
            created_at: storeMeeting.createdAt,
            ended_at: storeMeeting.endedAt,
          },
          summary: storeMeeting.postMeetingBatch?.status === 'done' ? storeMeeting.postMeetingBatch.summary : storeMeeting.summary,
          transcripts: storeMeeting.postMeetingBatch?.status === 'done' ? storeMeeting.postMeetingBatch.transcripts : storeMeeting.transcripts,
          postMeetingBatch: publicBatch(storeMeeting.postMeetingBatch),
          attendees: [...storeMeeting.participants.values()].map(publicParticipant),
          hasRecording: rec.hasRecording,
          recordingSize: rec.fileSize || null,
        });
      }
      return res.status(404).json({ error: 'Meeting not found in database', meetingId: req.params.meetingId });
    }
    res.json({
      success: true,
      ...details,
      hasRecording: rec.hasRecording,
      recordingSize: rec.fileSize || null,
    });
  }));

    // Meeting report export authorization.
  // Export routes are outside the single-segment /api/meetings/:id middleware,
  // so they verify the meeting token explicitly.
  async function authorizeExport(req, res, meetingId) {
    const meeting = store.get(meetingId);

    if (!meeting) {
      res.status(404).json({ error: 'Meeting session not found' });
      return null;
    }

    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];

    if (!token) {
      res.status(401).json({ error: 'A meeting token is required' });
      return null;
    }

    let claims;

    try {
      claims = await verifier.verify(token);
    } catch {
      res.status(401).json({ error: 'Meeting token is invalid or expired' });
      return null;
    }

    if (
      (config.authEnabled && (claims.sub !== req.auth?.user?.employeeId || !archiveAllowed(req, [], meeting))) ||
      claims.video?.room !== meeting.livekitRoom ||
      !claims.video?.roomJoin ||
      !meeting.participants.has(claims.sub)
    ) {
      res.status(403).json({ error: 'This token cannot access the meeting' });
      return null;
    }

    return meeting;
  }

  // Structured meeting report export.
  app.get('/api/meetings/:meetingId/export/json', asyncRoute(async (req, res) => {
    const meeting = await authorizeExport(req, res, req.params.meetingId);
    if (!meeting) return;

    const details = await getMeetingDetails(req.params.meetingId);

    if (!details) {
      return res.status(404).json({
        error: 'Meeting report is not available in database',
        meetingId: req.params.meetingId,
      });
    }

    const filename = `balicall-meeting-${req.params.meetingId}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    res.json({
      exportType: 'meeting-report',
      exportedAt: new Date().toISOString(),
      meeting: details.meeting,
      summary: details.summary,
      attendees: details.attendees,
      transcripts: details.transcripts,
    });
  }));

  // Formal meeting minutes PDF export.
  app.get('/api/meetings/:meetingId/export/pdf', asyncRoute(async (req, res) => {
    const meeting = await authorizeExport(req, res, req.params.meetingId);
    if (!meeting) return;

    const details = await getMeetingDetails(req.params.meetingId);

    if (!details) {
      return res.status(404).json({
        error: 'Meeting report is not available in database',
        meetingId: req.params.meetingId,
      });
    }

    const summary = details.summary || {};
    const attendees = Array.isArray(details.attendees) ? details.attendees : [];
    const transcripts = Array.isArray(details.transcripts) ? details.transcripts : [];

    const discussionPoints = asArray(summary.key_discussion_points);
    const decisions = asArray(summary.decisions);
    const actionItems = asArray(summary.action_items);
    const attendanceSummary = asArray(summary.attendance_summary);

    const filename = `balicall-meeting-${req.params.meetingId}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const doc = new PDFDocument({
      size: 'A4',
      margins: {
        top: 50,
        bottom: 50,
        left: 55,
        right: 55,
      },
      info: {
        Title: pdfText(summary.title || `Notulen ${details.meeting?.room_name || 'Meeting'}`),
        Author: 'BaliCall',
        Subject: 'Formal Meeting Minutes',
      },
    });

    doc.pipe(res);

    const pageWidth = 485;

    const heading = (title, level = 1) => {
      if (level === 1) {
        doc
          .moveDown(0.8)
          .font('Helvetica-Bold')
          .fontSize(14)
          .text(title)
          .moveDown(0.35);
      } else {
        doc
          .moveDown(0.45)
          .font('Helvetica-Bold')
          .fontSize(11)
          .text(title)
          .moveDown(0.2);
      }
    };

    const bulletList = items => {
      if (!items.length) {
        doc.font('Helvetica').fontSize(10).text('Tidak ada data yang tercatat.');
        return;
      }

      items.forEach(item => {
        doc
          .font('Helvetica')
          .fontSize(10)
          .text(`• ${pdfText(item)}`, {
            width: pageWidth,
            lineGap: 3,
          });
      });
    };

    const numberedList = items => {
      if (!items.length) {
        doc.font('Helvetica').fontSize(10).text('Tidak ada data yang tercatat.');
        return;
      }

      items.forEach((item, index) => {
        doc
          .font('Helvetica')
          .fontSize(10)
          .text(`${index + 1}. ${pdfText(item)}`, {
            width: pageWidth,
            lineGap: 3,
          });
      });
    };

    // Header
    doc
      .font('Helvetica-Bold')
      .fontSize(20)
      .text('BaliCall', { align: 'center' });

    doc
      .font('Helvetica')
      .fontSize(9)
      .text('Bali Tower Sentra — Internal Meeting & AI Minutes', { align: 'center' })
      .moveDown(0.8);

    doc
      .moveTo(55, doc.y)
      .lineTo(540, doc.y)
      .stroke()
      .moveDown(0.8);

    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .text(pdfText(summary.title || 'Notulen Rapat'), {
        align: 'center',
      })
      .moveDown(0.7);

    // Meeting metadata
    const meetingDate = details.meeting?.created_at
      ? new Date(details.meeting.created_at).toLocaleString('id-ID')
      : '-';

    const endedDate = details.meeting?.ended_at
      ? new Date(details.meeting.ended_at).toLocaleString('id-ID')
      : '-';

    doc
      .font('Helvetica')
      .fontSize(10)
      .text(`Ruang Rapat: ${pdfText(details.meeting?.room_name || meeting.roomName || '-')}`)
      .text(`Meeting ID: ${req.params.meetingId}`)
      .text(`Dimulai: ${meetingDate}`)
      .text(`Selesai: ${endedDate}`)
      .text(`Layanan AI: ${pdfText(summary.provider || 'Tidak diketahui')}`)
      .text(`Jumlah Ucapan: ${transcripts.length}`)
      .moveDown(0.5);

    heading('1. Ringkasan Rapat');
    doc
      .font('Helvetica')
      .fontSize(10)
      .text(pdfText(summary.executive_summary || 'Belum tersedia.'), {
        width: pageWidth,
        align: 'justify',
        lineGap: 3,
      });

    heading('2. Pokok Pembahasan');
    bulletList(discussionPoints);

    heading('3. Keputusan Rapat');
    numberedList(decisions);

    heading('4. Tindak Lanjut');

    if (!actionItems.length) {
      doc
        .font('Helvetica')
        .fontSize(10)
        .text('Tidak ada tindak lanjut yang tercatat.');
    } else {
      actionItems.forEach((item, index) => {
        const task = typeof item === 'object' ? item.task : item;
        const assignee = typeof item === 'object' ? item.assignee : '';
        const priority = typeof item === 'object' ? item.priority : '';
        const deadline = typeof item === 'object' ? item.deadline : '';

        doc
          .font('Helvetica-Bold')
          .fontSize(10)
          .text(`${index + 1}. ${pdfText(task || 'Tugas tidak ditentukan')}`);

        doc
          .font('Helvetica')
          .fontSize(9)
          .text(`   PIC / Penanggung jawab: ${pdfText(assignee || 'Belum ditentukan')}`)
          .text(`   Prioritas: ${pdfText(priority || 'Belum ditentukan')}`)
          .text(`   Tenggat / Syarat: ${pdfText(deadline || 'Belum ditentukan')}`)
          .moveDown(0.25);
      });
    }

    heading('5. Kehadiran');

    if (attendanceSummary.length) {
      bulletList(attendanceSummary);
    } else if (attendees.length) {
      attendees.forEach(attendee => {
        doc
          .font('Helvetica')
          .fontSize(10)
          .text(
            `• ${pdfText(attendee.employee_name || attendee.employee_id || 'Peserta')} — ${pdfText(attendee.department || 'Departemen tidak tersedia')}`,
            { lineGap: 3 },
          );
      });
    } else {
      doc
        .font('Helvetica')
        .fontSize(10)
        .text('Data peserta tidak tersedia.');
    }

    heading('6. Pengesahan');

    doc
      .font('Helvetica')
      .fontSize(10)
      .text(
        'Dokumen ini merupakan hasil pencatatan rapat dan peringkasan berbantuan AI. ' +
        'Dokumen dapat digunakan sebagai draft notulen untuk ditinjau dan disahkan oleh pihak yang berwenang.'
      )
      .moveDown(1.2);

    // Signature area
    const signatureY = doc.y;

    doc
      .font('Helvetica')
      .fontSize(10)
      .text('Disusun oleh,', 75, signatureY)
      .text('Disetujui oleh,', 355, signatureY);

    doc
      .moveTo(75, signatureY + 65)
      .lineTo(225, signatureY + 65)
      .stroke();

    doc
      .moveTo(355, signatureY + 65)
      .lineTo(505, signatureY + 65)
      .stroke();

    doc
      .font('Helvetica')
      .fontSize(9)
      .text('BaliCall / AI Meeting Assistant', 75, signatureY + 72)
      .text('Pihak yang berwenang', 355, signatureY + 72);

    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#666666')
      .text(
        `Diekspor pada ${new Date().toLocaleString('id-ID')}`,
        55,
        780,
        { width: pageWidth, align: 'center' },
      );

    doc.end();
  }));

  // Inbound LiveKit Webhook Receiver
  app.post('/api/livekit/webhook', asyncRoute(async (req, res) => {
    const rawBody = req.rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    const authHeader = req.headers['authorization'] || req.headers['authorize'];
    let event;

    try {
      event = await webhookReceiver.receive(rawBody, authHeader);
    } catch (verifyErr) {
      return res.status(401).json({ error: 'Unauthorized webhook signature' });
    }

    const logItem = {
      id: `wh-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      time: new Date().toISOString(),
      event: event.event,
      roomName: event.room?.name || 'N/A',
      participant: event.participant?.name || event.participant?.identity || 'N/A',
      details: { roomSid: event.room?.sid, participantIdentity: event.participant?.identity },
    };
    webhookLogs.unshift(logItem);
    if (webhookLogs.length > 50) webhookLogs.pop();

    if (event.event?.startsWith('egress_')) {
      const egressResult = await storage.egress.handleEgressWebhook(event, store);
      if (egressResult?.meetingId) postMeetingBatch.schedule(egressResult.meetingId);
      return res.json({ success: true, event: event.event, ...(egressResult || {}) });
    }

    const applied = store.applyLivekitEvent(event, config.attendanceGraceMs ?? 10000);
    if (applied.resumed) attendanceFinalizer.cancel(applied.meetingId);
    if (applied.meetingId) postMeetingBatch.schedule(applied.meetingId);
    if (applied.meetingId && !applied.duplicate) {
      const meeting = store.get(applied.meetingId);
      if (!applied.ignored && event.event === 'participant_joined' && event.participant?.identity === meeting.hostId) {
        syncHostPermissions(meeting);
      }
      await saveMeeting(meeting);
      await saveAttendees(meeting.id, [...meeting.participants.values()]);
    }
    if (applied.finalize || applied.duplicate) attendanceFinalizer.enqueue(applied.meetingId);
    res.json({ success: true, event: event.event, ...applied });
  }));

  app.get('/api/livekit/webhooks', (_req, res) => {
    res.json({ success: true, count: webhookLogs.length, logs: webhookLogs });
  });

  // Outbound Webhook Manual Dispatcher
  app.post('/api/meetings/:id/dispatch-webhook', asyncRoute(async (req, res) => {
    const meeting = store.get(req.params.id);
    const targetUrl = req.body?.targetUrl || config.outboundWebhookUrl;
    if (!targetUrl) return res.status(400).json({ error: 'No targetUrl provided in request body or OUTBOUND_WEBHOOK_URL config' });

    const payload = {
      event: 'meeting.summary.dispatched',
      meetingId: req.params.id,
      roomName: meeting?.roomName || null,
      summary: meeting?.summary || req.body?.summary || null,
      dispatchedAt: new Date().toISOString(),
    };

    const response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    res.json({ success: true, targetUrl, status: response.status });
  }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found' }));

  // Proxy LiveKit HTTP validation & HEAD checks when serving over single-origin HTTPS (:3001)
  app.all(['/livekit', '/livekit/*'], asyncRoute(async (req, res) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      return res.status(405).send('Method Not Allowed');
    }
    const base = new URL((config.livekitInternalUrl || 'ws://127.0.0.1:7880').replace(/^ws/, 'http'));
    const suffix = req.originalUrl.replace(/^\/livekit(?=\/|\?|$)/, '') || '/';
    const upstreamUrl = new URL(suffix, `${base.origin}${base.pathname.replace(/\/+$/, '')}/`);
    const headers = {};
    for (const key of ['authorization', 'accept', 'user-agent', 'x-forwarded-for', 'x-forwarded-proto']) {
      const val = req.get(key);
      if (val) headers[key] = val;
    }
    try {
      const upstream = await fetchImpl(upstreamUrl.href, {
        method: req.method,
        headers,
        signal: AbortSignal.timeout(5000),
      });
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type');
      if (ct) res.setHeader('Content-Type', ct);
      if (req.method === 'HEAD') return res.end();
      const body = Buffer.from(await upstream.arrayBuffer());
      return res.send(body);
    } catch {
      return res.status(502).send('LiveKit SFU unavailable');
    }
  }));

  if (existsSync(join(config.clientDist, 'index.html'))) {
    app.use(express.static(config.clientDist));
    app.get('*', (_req, res) => res.sendFile(join(config.clientDist, 'index.html')));
  }

  app.use((error, req, res, _next) => {
    if (res.headersSent) return _next(error);
    const status = error.status || (error.type === 'entity.too.large' ? 413 : 500);
    if (status >= 500) console.error('API request failed:', {requestId:req.requestId,method:req.method,path:req.route?.path||req.path,status,message:error.message});
    res.status(status).json({ error: status === 500 ? 'Server could not complete the request. Check service logs and data storage.' : error.message,requestId:req.requestId });
  });

  return { app, store, notificationTick:()=>notifications?.tick(), close(){postMeetingBatch.close();attendanceFinalizer.close();notifications?.close();} };
}
