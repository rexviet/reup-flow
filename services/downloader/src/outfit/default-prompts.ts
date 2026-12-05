/**
 * The prompts a new node starts with; each node keeps its own copy, editable. START, START_BG
 * and the body of DANCE, DANCE_BG, SWAP and SWAP_BG are verbatim from
 * plans/261202-1414-dance-outfit-change-tool/plan.md. The first-frame prefix of DANCE is
 * from output/outfit-strong-prompt-261203/dance-strong.txt; the stance sentences of SWAP and
 * both START_ORIGINAL texts are the user's approved wording, kept verbatim.
 *
 * The plain set is the user's own wording for the light-gray studio. The background set is
 * used when the project has a background image: only the background wording differs, so
 * the hard-coded studio does not pull the scene back to grey.
 */
const DANCE_INTRO_STUDIO =
  'A young woman performs a lively, free-spirited K-pop style dance in a photo studio, full body visible from head to feet at all times.';
const DANCE_INTRO_BG =
  'A young woman performs a lively, free-spirited K-pop style dance in the place shown in the starting frame, full body visible from head to feet at all times.';
const SETTING_STUDIO =
  'Setting: plain seamless light-gray studio backdrop with a soft vignette and a soft floor shadow, soft even lighting, no props.';
const SETTING_BG =
  'Setting: exactly the background shown in the starting frame, unchanged for the whole video, no new props or people, lighting consistent with the scene.';

function dance(intro: string, setting: string): string {
  return `${intro} She dances with real energy and joy, using her whole body: hips, shoulders, arms, legs and hair all moving together, natural and confident like a trained dancer having fun.

Choreography:

0-2s: she bounces into the beat, steps to the left and right with bent knees, shoulders popping, arms swinging wide.
2-4s: she turns her whole body to show her back to the camera with a sassy step, looks back over her shoulder with a smile, then turns her whole body back around to face the camera, hips and feet turning together with her shoulders.
4-6s: she steps forward and back in a quick groove, rolls her body in a smooth wave from chest to hips, arms flowing up over her head.
6-8s: a quick half turn to the side and back, a playful hair flip, and she finishes facing the camera with both hands clasped at her chest, smiling, holding still.

Camera: locked-off static shot, eye level, vertical 9:16, no zoom, no pan, no camera movement. Her whole body stays inside the frame during every move, including the spins.

${setting}

Style: photorealistic, consistent face, hair and outfit throughout, natural momentum and weight shifts, fabric and hair react to every move, correct hands and fingers, no motion glitches.

Audio: quiet studio room tone only, no music, no speech.`;
}

/**
 * Put in front of every dance prompt: without it the video model re-poses and re-frames
 * her, and the cut between two segments jumps. The first paragraph of
 * output/outfit-strong-prompt-261203/dance-strong.txt, verbatim.
 */
export const FIRST_FRAME_PREFIX =
  'Image-to-video. The attached image is the EXACT first frame of the video. Frame 0 must be identical to the attached image: same pose (keep her arms exactly where they are in the image), same body position and size in the frame, same camera framing, same outfit, same background and lighting. Do not redraw, re-pose, re-center or reframe her. Start the motion directly from this exact pose.';

/** SWAP and SWAP_BG of the first version, unchanged. */
const SWAP =
  'Edit the first image: [Image #1] change only her outfit to match the second image [Image #2]. Keep everything else exactly the same: her face and identity (match the second image), hairstyle, body pose, hand positions, body size and position in the frame, camera angle, lighting, and the plain light-gray studio background. Photorealistic, natural fabric folds that follow her current pose. Keep the exact same background color, vignette, floor shadow, and the exact same body size and position in the frame as the first image.';
const SWAP_BG =
  'Edit the first image: [Image #1] change only her outfit to match the second image [Image #2]. Keep everything else exactly the same: her face and identity (match the second image), hairstyle, body pose, hand positions, body size and position in the frame, camera angle, lighting, and the background. Photorealistic, natural fabric folds that follow her current pose. Keep the exact same background, floor shadow, and the exact same body size and position in the frame as the first image.';

/** Added to SWAP and SWAP_BG, so the edited frame keeps the stance the next video starts from. */
export const SWAP_STANCE =
  'Keep her exact leg and feet stance from the first image: which leg is in front, whether her legs are crossed or apart, the angle of each foot and where her feet touch the floor. Do not move, recenter, rescale or reframe her: her head, hips and feet stay at the same places in the frame as in the first image.';

/** Every default, by the names `GET /prompt-defaults` answers with. */
export const PROMPT_DEFAULTS = {
  /** The character alone, in her own outfit, in the studio; input `[character]`. */
  start_original:
    'Take the woman from the image [Image #1] exactly as she is, in her own outfit from that image, unchanged: same garments, colours, fabric and details. Show her standing in a relaxed neutral pose facing the camera, full body visible from head to feet, vertical 9:16, plain seamless light-gray studio backdrop with a soft vignette and soft floor shadow, soft even lighting. Keep her face, identity, hairstyle and outfit exactly as in the image. Photorealistic.',
  /** The same in the background's place; inputs `[character, background]`. */
  start_original_bg:
    'Take the woman from the first image [Image #1] exactly as she is, in her own outfit from that image, unchanged: same garments, colours, fabric and details. Show her standing in a relaxed neutral pose facing the camera in the place shown in the second image [Image #2], full body visible from head to feet, vertical 9:16. Use the second image as the background exactly: same place, perspective, colours and lighting, with a natural contact shadow under her feet and lighting on her that matches the scene. Keep her face, identity, hairstyle and outfit exactly as in the first image. Photorealistic.',
  /** The character in another outfit; inputs `[character, outfit]`. */
  start:
    'Combine the two images: the woman from the first image [Image #1] wearing the outfit from the second image [Image #2], standing in a relaxed neutral pose facing the camera, full body visible from head to feet, vertical 9:16, plain seamless light-gray studio backdrop with a soft vignette and soft floor shadow, soft even lighting. Keep her face, identity and hairstyle exactly as in the first image. Photorealistic.',
  /** The same in the background's place; inputs `[character, outfit, background]`. */
  start_bg:
    'Combine the three images: the woman from the first image [Image #1] wearing the outfit from the second image [Image #2], standing in a relaxed neutral pose facing the camera in the place shown in the third image [Image #3], full body visible from head to feet, vertical 9:16. Use the third image as the background exactly: same place, perspective, colours and lighting, with a natural contact shadow under her feet and lighting on her that matches the scene. Keep her face, identity and hairstyle exactly as in the first image. Photorealistic.',
  /** Another outfit on a cut frame; inputs `[frame, outfit]`. */
  swap: `${SWAP} ${SWAP_STANCE}`,
  /** The same, keeping the background of the frame. */
  swap_bg: `${SWAP_BG} ${SWAP_STANCE}`,
  /** Input `[image]`. */
  dance: `${FIRST_FRAME_PREFIX}\n\n${dance(DANCE_INTRO_STUDIO, SETTING_STUDIO)}`,
  dance_bg: `${FIRST_FRAME_PREFIX}\n\n${dance(DANCE_INTRO_BG, SETTING_BG)}`,
} as const;
export type PromptDefaultName = keyof typeof PROMPT_DEFAULTS;

/** Node types whose prompt has a default. */
export type PromptedNodeType = 'image' | 'video';

/**
 * Which default a node gets for its current wiring. An `image` node with a character subject
 * starts the chain: START_ORIGINAL without an outfit edge, START with one, `_bg` when a
 * background edge is wired. Any other `image` node (a frame or image subject, or none yet)
 * swaps the outfit: SWAP, or SWAP_BG when the project has a background node. A `video` node
 * dances: DANCE, or DANCE_BG when the project has a background node.
 */
export function defaultPromptName(
  nodeType: PromptedNodeType,
  subjectType: string | null,
  hasOutfit: boolean,
  hasBackgroundEdge: boolean,
  projectHasBackground: boolean,
): PromptDefaultName {
  if (nodeType === 'video') return projectHasBackground ? 'dance_bg' : 'dance';
  if (subjectType === 'character') {
    const base = hasOutfit ? 'start' : 'start_original';
    return hasBackgroundEdge ? `${base}_bg` : base;
  }
  return projectHasBackground ? 'swap_bg' : 'swap';
}

export function defaultPromptFor(
  nodeType: PromptedNodeType,
  subjectType: string | null,
  hasOutfit: boolean,
  hasBackgroundEdge: boolean,
  projectHasBackground: boolean,
): string {
  return PROMPT_DEFAULTS[defaultPromptName(nodeType, subjectType, hasOutfit, hasBackgroundEdge, projectHasBackground)];
}
