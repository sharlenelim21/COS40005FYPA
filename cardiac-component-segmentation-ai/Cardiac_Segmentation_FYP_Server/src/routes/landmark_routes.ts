import express, { Request, Response } from "express";
import multer from "multer";
import axios from "axios";
import FormData from "form-data";
import { isAuth, isAuthAndNotGuest } from "../services/passportjs";
import { injectGpuAuthToken } from "../middleware/gpuauthmiddleware";
import { startLandmarkInference, findLandmarkCompletionForCurrentMasks } from "../services/landmark_inference";
import {
  jobModel,
  readProjectLandmark,
  createProjectLandmark,
  updateProjectLandmark,
  projectLandmarkModel,
  projectSegmentationMaskModel,
  userCanAccessProject,
  userModel,
  UserRole,
} from "../services/database";
import { JobStatus, IProjectLandmark, IProjectLandmarkDocument } from "../types/database_types";
import logger from "../services/logger";
import { getFreshGPUServerAddress, getCurrentToken } from "../services/gpu_auth_client";
import { resolveRvInsertionPoints, resolveRvInsertionSlices } from "../services/rv_insertion_points";
import { applyTemplateGuard } from "../middleware/template_guard";
import { findViewableProject } from "../services/template_access";

const memUpload = multer({ storage: multer.memoryStorage() });

const router = express.Router();
applyTemplateGuard(router); // template projects are read-only for everyone but their owner
const serviceLocation = "LandmarkRoutes";

const parseCompletedLandmarkJobResult = (job: any) => {
  try {
    // Stored exactly as the GPU service sent it -- rv_insertion_1/rv_insertion_2 are the model's raw
    // channel order (per the client's 2026-12 decision to remove the anterior/inferior geometric
    // check), and must never be re-labelled on every read.
    const r = typeof job.result === "string" ? JSON.parse(job.result) : job.result;
    if (!r) return null;

    // Old format already has predictions[]
    if (Array.isArray(r.predictions) && r.predictions.length > 0) return r;

    const sliceToPrediction = (s: any, frame_id: number) => ({
      frame_id,
      slice_id: s.slice,
      rv_insertion_1: [s.lm1?.x ?? 0, s.lm1?.y ?? 0],
      rv_insertion_2: [s.lm2?.x ?? 0, s.lm2?.y ?? 0],
      // Carry through quality fields so the frontend can show confidence dots
      flag:        s.flag,
      confidence:  s.confidence,
      model_used:  s.model_used,
      display_mean: s.display_mean ?? null,
      hm1_max:     s.hm1_max,
      hm2_max:     s.hm2_max,
      lm_dist:     s.lm_dist,
    });

    // The GPU processes the NIfTI's spatial slices (shape[2]) for every cardiac frame.
    // Each entry carries s.frame (cardiac phase) and s.slice (SPATIAL slice index). Results from
    // before per-frame detection have no s.frame and were ED-only, so they read as frame 0.
    // The tar image cache keys are {projectId}_f{frame}_s{slice}, so:
    //   frame_id = s.frame ?? 0
    //   slice_id = s.slice  (spatial position in the stack)
    // This lets getMRIImage(frame, slice) resolve correctly and the mask overlay lookup also
    // matches editable_frame_F_slice_N_*.
    if (Array.isArray(r.slices) && r.slices.length > 0) {
      const predictions = r.slices.map((s: any) => sliceToPrediction(s, typeof s.frame === "number" ? s.frame : 0));
      return {
        predictions,
        total_frames: r.n_total ?? predictions.length,
        model_used:   "UNetResNet34 Landmark",
        image_dimensions: r.image_dimensions ?? { width: 0, height: 0 },
        avg_lm1:       r.avg_lm1,
        avg_lm2:       r.avg_lm2,
        n_total:       r.n_total,
        n_collapsed:   r.n_collapsed,
        n_2ch:         r.n_2ch,
        n_1ch_fallback: r.n_1ch_fallback,
        n_frames:      r.n_frames,
      };
    }

    return null;
  } catch {
    return null;
  }
};

router.post(
  "/start/:projectId",
  isAuth,
  injectGpuAuthToken,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const projectId = String(req.params.projectId);
      const result = await startLandmarkInference(
        projectId,
        req.user,
        res.locals.gpuAuthToken,
        {
          model: req.body?.model || "unetresnet34-landmark",
          deviceType: req.body?.deviceType || "auto",
          checkpointPath: req.body?.checkpointPath,
          segmentationModel: req.body?.segmentationModel || "medsam",
        },
      );

      if (result.statusCode === 409) {
        res.status(409).json({
          success: false,
          message: result.message,
          reason: result.reason,
          jobUuid: result.uuid,
          jobStatus: result.jobStatus,
          startedAt: result.startedAt,
        });
        return;
      }

      if (!result.success) {
        res.status(500).json(result);
        return;
      }

      res.status(202).json(result);
    } catch (error: any) {
      logger.error(`${serviceLocation}: Error starting landmark detection`, {
        projectId: req.params.projectId,
        message: error?.message,
        stack: error?.stack,
      });
      res.status(500).json({
        success: false,
        message: error?.message || "Failed to start landmark detection.",
      });
    }
  },
);

router.get(
  "/results/:projectId",
  isAuth,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const projectId = String(req.params.projectId);
      // Owner or Admin may view landmark results; anyone may view a template's (read-only).
      // Jobs are looked up by project only — the viewer may not be who triggered them.
      const viewable = await findViewableProject(projectId, req.user);
      if (!viewable) {
        res.status(404).json({ success: false, message: "Project not found.", result: null });
        return;
      }
      const jobUuid = typeof req.query.jobUuid === "string" ? req.query.jobUuid : null;
      if (jobUuid) {
        const job = await jobModel
          .findOne({
            uuid: jobUuid,
            projectid: projectId,
          })
          .lean();

        if (!job) {
          res.status(200).json({ success: true, result: null, job: null });
          return;
        }

        if (job.status !== JobStatus.COMPLETED || !job.result) {
          res.status(200).json({
            success: true,
            result: null,
            job: { uuid: job.uuid, status: job.status, message: job.message, progress: typeof job.progress === "number" ? job.progress : null },
          });
          return;
        }

        const parsedResult = parseCompletedLandmarkJobResult(job);
        res.status(200).json({
          success: true,
          result: parsedResult,
          source: parsedResult ? "job_result" : "none",
          job: {
            uuid: job.uuid,
            status: job.status,
            message: parsedResult ? undefined : "Completed landmark job result could not be parsed.",
          },
        });
        return;
      }

      // Landmark jobs only: without the model filter, 10 newer completed jobs
      // of any other kind pushed the saved landmark result out of this window
      // and the page re-ran detection.
      const completedJobs = await jobModel
        .find({
          projectid: projectId,
          model_used: /landmark/i,
          status: JobStatus.COMPLETED,
          result: { $exists: true, $ne: null },
        })
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(10)
        .lean();

      for (const job of completedJobs) {
        const parsedResult = parseCompletedLandmarkJobResult(job);
        if (parsedResult) {
          res.status(200).json({
            success: true,
            result: parsedResult,
            source: "job_result",
          });
          return;
        }
      }

      res.status(200).json({
        success: true,
        result: null,
        source: "none",
        message: "No saved landmark result found yet.",
      });
    } catch (error: any) {
      logger.error(`${serviceLocation}: Error reading landmark results`, {
        projectId: req.params.projectId,
        message: error?.message,
        stack: error?.stack,
      });
      res.status(500).json({
        success: false,
        result: null,
        message: error?.message || "Failed to read landmark results.",
      });
    }
  },
);

router.get(
  "/jobs/:projectId",
  isAuth,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const projectId = String(req.params.projectId);
      // Owner, Admin, or anyone for a template. Jobs are scoped by project, not by
      // the requesting user (see /results above for why).
      const viewable = await findViewableProject(projectId, req.user);
      if (!viewable) {
        res.status(404).json({ success: false, message: "Project not found.", jobs: [] });
        return;
      }
      const jobs = await jobModel
        .find({ projectid: projectId })
        .select({ result: 0 })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean();
      const landmarkCompletion = await findLandmarkCompletionForCurrentMasks(projectId);

      res.status(200).json({ success: true, jobs, landmarkCompletion });
    } catch (error: any) {
      logger.error(`${serviceLocation}: Error reading landmark jobs`, {
        projectId: req.params.projectId,
        message: error?.message,
        stack: error?.stack,
      });
      res.status(500).json({
        success: false,
        message: error?.message || "Failed to read landmark jobs.",
        jobs: [],
      });
    }
  },
);

// ── POST /compute-strain/:projectId ──────────────────────────────────────────
// Accepts ED + ES NIfTI uploads, proxies to GPU /bullseye/compute-strain.
// Landmark coordinates for this project are looked up automatically.
router.post(
  "/compute-strain/:projectId",
  isAuth,
  memUpload.fields([
    { name: "ed_file", maxCount: 1 },
    { name: "es_file", maxCount: 1 },
  ]),
  async (req: Request, res: Response): Promise<void> => {
    const projectId = String(req.params.projectId);
    const files = req.files as { [field: string]: Express.Multer.File[] } | undefined;
    const edFile = files?.["ed_file"]?.[0];
    const esFile = files?.["es_file"]?.[0];

    if (!edFile || !esFile) {
      res.status(400).json({ message: "Both ed_file and es_file are required." });
      return;
    }

    try {
      // Prefer the user's SAVED landmark edits over the raw AI detection, so
      // computed strain reflects the newest corrected RV insertion points.
      const { lm1, lm2, savedDocId, usedSavedEdits } = await resolveRvInsertionPoints(projectId);
      if (usedSavedEdits) {
        logger.info(`${serviceLocation}: compute-strain using saved landmark edits (doc ${savedDocId}) for project ${projectId}.`);
      }

      const gpuBaseUrl = await getFreshGPUServerAddress();
      const token = getCurrentToken();
      if (!gpuBaseUrl || !token) {
        res.status(503).json({ message: "GPU service unavailable." });
        return;
      }

      const form = new FormData();
      form.append("ed_file", edFile.buffer, { filename: edFile.originalname, contentType: "application/octet-stream" });
      form.append("es_file", esFile.buffer, { filename: esFile.originalname, contentType: "application/octet-stream" });
      if (lm1) {
        form.append("rv_insertion_1_x", String(lm1.x));
        form.append("rv_insertion_1_y", String(lm1.y));
      }
      if (lm2) {
        form.append("rv_insertion_2_x", String(lm2.x));
        form.append("rv_insertion_2_y", String(lm2.y));
      }
      // Per-slice landmarks of frame 0 (the uploaded files carry no frame index).
      const rvSlices = await resolveRvInsertionSlices(projectId, 0);
      if (rvSlices.length) form.append("rv_insertion_slices", JSON.stringify(rvSlices));

      const response = await axios.post(`${gpuBaseUrl}/bullseye/compute-strain`, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
        timeout: 120000,
      });

      logger.info(`${serviceLocation}: Strain computed for project ${projectId} | alignment=${response.data?.alignment_source}`);
      res.status(200).json(response.data);
    } catch (err: any) {
      logger.error(`${serviceLocation}: compute-strain failed for project ${projectId}: ${err?.message}`);
      res.status(500).json({ message: err?.response?.data?.detail ?? err?.message ?? "Strain computation failed." });
    }
  },
);

// ── Merge helper for editable landmark frames ────────────────────────────────
// Mirrors mergeFramesData() in segmentation_routes.ts: merges incoming
// frame/slice/landmark-point data into the existing editable doc's frames,
// keyed by frameindex -> sliceindex -> landmark key, so unedited slices are
// preserved untouched alongside newly-edited ones.
function mergeLandmarkFramesData(
  existingFrames: IProjectLandmarkDocument['frames'] | undefined,
  requestedFramesPayload: IProjectLandmarkDocument['frames'],
): IProjectLandmarkDocument['frames'] {
  const baseFrames = existingFrames ? JSON.parse(JSON.stringify(existingFrames)) : [];
  const framesMap = new Map<number, IProjectLandmarkDocument['frames'][0]>();

  for (const frame of baseFrames) {
    framesMap.set(frame.frameindex, frame);
  }

  for (const reqFrame of requestedFramesPayload) {
    const dbFrame = framesMap.get(reqFrame.frameindex);

    if (!dbFrame) {
      framesMap.set(reqFrame.frameindex, JSON.parse(JSON.stringify(reqFrame)));
      continue;
    }

    if (reqFrame.frameinferred !== undefined) {
      dbFrame.frameinferred = reqFrame.frameinferred;
    }

    if (reqFrame.slices !== undefined) {
      const slicesMap = new Map<number, IProjectLandmarkDocument['frames'][0]['slices'][0]>();
      const currentSlicesOfDbFrame = Array.isArray(dbFrame.slices) ? dbFrame.slices : [];
      for (const slice of currentSlicesOfDbFrame) {
        slicesMap.set(slice.sliceindex, slice);
      }

      for (const reqSlice of reqFrame.slices) {
        const dbSlice = slicesMap.get(reqSlice.sliceindex);
        if (dbSlice) {
          if (reqSlice.landmarks !== undefined) {
            dbSlice.landmarks = reqSlice.landmarks.map((point) => JSON.parse(JSON.stringify(point)));
          }
        } else {
          slicesMap.set(reqSlice.sliceindex, JSON.parse(JSON.stringify(reqSlice)));
        }
      }
      dbFrame.slices = Array.from(slicesMap.values()).sort((a, b) => a.sliceindex - b.sliceindex);
    }
  }
  return Array.from(framesMap.values()).sort((a, b) => a.frameindex - b.frameindex);
}

// ── PUT /save-landmarks/:projectId ───────────────────────────────────────────
// Persists user-edited landmark points. Scoped per segmentationModel, same
// convention as segmentation's save-manual-segmentation route. Unlike
// segmentation (which always has a pre-seeded editable doc from the AI output
// step), landmarks have no such seed step, so the first save for a given
// model creates the editable doc rather than 404ing.
/**
 * Mark stored strain results stale after a landmark edit.
 *
 * Landmarks define the AHA segment alignment, so editing them changes regional
 * strain (and, to a lesser degree, the global peaks). Rather than auto-recompute
 * — the full-cycle series costs one GPU pass per frame, and users often make
 * several edits in a row — we stamp the results so the UI can offer a one-click
 * recompute and never present stale numbers as current.
 *
 * Applies to every editable mask in the project: landmark edits are shared
 * across segmentation models, so both the UNet and MedSAM results go stale.
 * Best-effort — a failure here must never fail the landmark save itself.
 */
async function markStrainStaleAfterLandmarkEdit(projectId: string): Promise<void> {
  try {
    const stamp = new Date().toISOString();
    // Two separate, separately-scoped updates — not one `$or`-matched update setting both dot
    // paths unconditionally. The old single-update version matched a doc that had EITHER field
    // via `$or`, then set `strain.staleSince` AND `strainSeries.staleSince` on it regardless —
    // Mongo's dot notation creates the parent object if it's missing, so a mask with only
    // `strainSeries` (e.g. from "Compute all frames") got a brand-new `strain: { staleSince }`
    // with no `segments`, which crashed every reader that assumed a present `strain` object is
    // always a real computed result (reported live, 2026-10, right after a Doctor Accept).
    const [strainResult, seriesResult] = await Promise.all([
      projectSegmentationMaskModel.updateMany(
        { projectid: projectId, isMedSAMOutput: false, strain: { $exists: true } },
        { $set: { "strain.staleSince": stamp } },
      ),
      projectSegmentationMaskModel.updateMany(
        { projectid: projectId, isMedSAMOutput: false, strainSeries: { $exists: true } },
        { $set: { "strainSeries.staleSince": stamp } },
      ),
    ]);
    const modifiedCount = strainResult.modifiedCount + seriesResult.modifiedCount;
    if (modifiedCount > 0) {
      logger.info(
        `${serviceLocation}: Landmark edit for project ${projectId} marked strain stale on ${modifiedCount} mask field(s).`,
      );
    }
  } catch (err: any) {
    logger.warn(
      `${serviceLocation}: Failed to mark strain stale for project ${projectId}: ${err?.message}`,
    );
  }
}

router.put(
  "/save-landmarks/:projectId",
  isAuthAndNotGuest,
  async (req: Request, res: Response): Promise<void> => {
    const projectId = String(req.params.projectId);
    const userId = (req.user as any)?._id;
    const { name, description, frames: framesFromBody, segmentationModel, landmarkModel } = req.body as {
      name?: string;
      description?: string;
      frames?: IProjectLandmark['frames'];
      segmentationModel?: string;
      landmarkModel?: string;
    };

    if (!userId) {
      res.status(401).json({ success: false, message: "Unauthorized. User not identified." });
      return;
    }
    if (!projectId) {
      res.status(400).json({ success: false, message: "Project ID is required." });
      return;
    }
    if (!Array.isArray(framesFromBody) || framesFromBody.length === 0) {
      res.status(400).json({ success: false, message: "'frames' must be a non-empty array." });
      return;
    }
    // Saved exactly as the user positioned it -- re-labelling anterior/inferior by Y-position here
    // would flip the point right back after the user deliberately moved it (direct request, 2026-11-24).
    const orderedFrames = framesFromBody;

    try {
      // Owner (Doctor) or Admin may save here. This endpoint previously had NO ownership
      // check at all, letting any authenticated non-guest edit any project's landmarks.
      const access = await userCanAccessProject(projectId, req.user!);
      if (!access.canRun) {
        logger.warn(`${serviceLocation}: User ${userId} tried to save landmarks for project ${projectId}, which they cannot edit.`);
        res.status(403).json({ success: false, message: "Access denied to this project." });
        return;
      }

      const landmarksResult = await readProjectLandmark(projectId);

      if (!landmarksResult.success && landmarksResult.message?.includes("does not exist")) {
        res.status(404).json({ success: false, message: `Project ${projectId} not found.` });
        return;
      }

      // Landmark edits are shared across segmentation models — one editable SLOT per project.
      // A manually-corrected RV insertion point is an anatomical location on the image, not a
      // per-model value, so this is never partitioned by segmentationModel.
      const candidateDocs = (landmarksResult.projectlandmarks ?? []).filter(doc => !doc.isModelOutput);
      const editableDoc = candidateDocs[0];

      if (!editableDoc || !editableDoc._id) {
        const created = await createProjectLandmark({
          projectid: projectId,
          name: name || `Manual Landmarks - ${new Date().toISOString()}`,
          description,
          isSaved: true,
          isModelOutput: false,
          segmentationModel: segmentationModel as any,
          landmarkModel,
          frames: orderedFrames,
        });

        if (!created.success || !created.projectlandmark) {
          res.status(500).json({ success: false, message: created.message || "Failed to create landmark doc." });
          return;
        }

        logger.info(`${serviceLocation}: Created new editable landmark doc ${created.projectlandmark._id} for project ${projectId}.`);
        await markStrainStaleAfterLandmarkEdit(projectId);
        res.status(200).json({
          success: true,
          message: "Landmark edits saved successfully.",
          landmark: created.projectlandmark,
        });
        return;
      }

      const mergedFrames = mergeLandmarkFramesData(editableDoc.frames, orderedFrames);
      const updated = await updateProjectLandmark(editableDoc._id.toString(), {
        isSaved: true,
        name: name ?? editableDoc.name,
        description: description ?? editableDoc.description,
        segmentationModel: (segmentationModel as any) ?? editableDoc.segmentationModel,
        landmarkModel: landmarkModel ?? editableDoc.landmarkModel,
        frames: mergedFrames,
      });

      if (!updated.success || !updated.projectlandmark) {
        res.status(500).json({ success: false, message: updated.message || "Failed to update landmark doc." });
        return;
      }

      logger.info(`${serviceLocation}: Updated editable landmark doc ${editableDoc._id} for project ${projectId}.`);
      await markStrainStaleAfterLandmarkEdit(projectId);
      res.status(200).json({
        success: true,
        message: "Landmark edits saved successfully.",
        landmark: updated.projectlandmark,
      });
    } catch (error: any) {
      logger.error(`${serviceLocation}: Error saving landmark edits`, {
        projectId,
        message: error?.message,
        stack: error?.stack,
      });
      res.status(500).json({ success: false, message: error?.message || "Failed to save landmark edits." });
    }
  },
);

// ── GET /load-landmarks/:projectId ───────────────────────────────────────────
// Returns the project's single saved editable landmark doc (if any).
//
// Landmark edits are shared across segmentation models: a manually-corrected RV
// insertion point is an anatomical location on the MRI image, independent of
// which segmentation model (unet/medsam) seeded the AI's initial 2ch detection.
// So the segmentationModel query param is accepted for backward compatibility
// but ignored — there is one editable doc per project.
router.get(
  "/load-landmarks/:projectId",
  isAuth,
  async (req: Request, res: Response): Promise<void> => {
    const projectId = String(req.params.projectId);

    try {
      // Owner or Admin may read; anyone may read a template's. Previously this had NO
      // access check — any authenticated user could read another project's landmarks by id.
      const viewable = await findViewableProject(projectId, req.user);
      if (!viewable) {
        res.status(404).json({ success: false, result: null, message: "Project not found." });
        return;
      }

      const landmarksResult = await readProjectLandmark(projectId);
      const candidateDocs = (landmarksResult.projectlandmarks ?? []).filter(doc => !doc.isModelOutput);
      const editableDoc = candidateDocs[0];
      const editableJson: any = typeof (editableDoc as any)?.toJSON === "function"
        ? (editableDoc as any).toJSON()
        : editableDoc ?? null;

      // Returned exactly as stored -- see the save route's own comment on why this is never
      // re-labelled by position.
      res.status(200).json({
        success: true,
        result: editableJson ? { ...editableJson, frames: editableJson.frames ?? [] } : null,
      });
    } catch (error: any) {
      logger.error(`${serviceLocation}: Error loading landmark edits`, {
        projectId,
        message: error?.message,
        stack: error?.stack,
      });
      res.status(500).json({ success: false, result: null, message: error?.message || "Failed to load landmark edits." });
    }
  },
);

export default router;
