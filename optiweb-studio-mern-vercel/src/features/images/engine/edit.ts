import { targetSize } from "./plan";

export type CropAspect = "original" | "1:1" | "4:3" | "3:2" | "16:9" | "3:4" | "2:3" | "9:16";
export type UpscaleTarget = "none" | "1080p" | "1440p" | "4k";

export type ImageEditSettings = {
  rotation: 0 | 90 | 180 | 270;
  flipHorizontal: boolean;
  flipVertical: boolean;
  cropAspect: CropAspect;
  brightness: number;
  contrast: number;
  saturation: number;
  exposure: number;
  sharpness: number;
  upscaleTarget: UpscaleTarget;
};

export const DEFAULT_IMAGE_EDIT: ImageEditSettings = {
  rotation: 0,
  flipHorizontal: false,
  flipVertical: false,
  cropAspect: "original",
  brightness: 100,
  contrast: 100,
  saturation: 100,
  exposure: 0,
  sharpness: 0,
  upscaleTarget: "none",
};

const UPSCALE_BOUNDS: Record<Exclude<UpscaleTarget, "none">, { width: number; height: number }> = {
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  "4k": { width: 3840, height: 2160 },
};

const ASPECT_RATIO: Record<Exclude<CropAspect, "original">, number> = {
  "1:1": 1,
  "4:3": 4 / 3,
  "3:2": 3 / 2,
  "16:9": 16 / 9,
  "3:4": 3 / 4,
  "2:3": 2 / 3,
  "9:16": 9 / 16,
};

export type EditGeometry = {
  rotatedWidth: number;
  rotatedHeight: number;
  cropX: number;
  cropY: number;
  cropWidth: number;
  cropHeight: number;
  outputWidth: number;
  outputHeight: number;
  changed: boolean;
};

/** Center-crops to a chosen ratio, then computes the output dimensions after rotation and resize limits. */
export function imageEditGeometry(
  width: number,
  height: number,
  edit: ImageEditSettings = DEFAULT_IMAGE_EDIT,
  maxWidth: number | null = null,
  maxHeight: number | null = null,
): EditGeometry {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error("Image dimensions must be positive numbers.");
  }
  const quarterTurn = edit.rotation === 90 || edit.rotation === 270;
  const rotatedWidth = quarterTurn ? height : width;
  const rotatedHeight = quarterTurn ? width : height;
  let cropWidth = rotatedWidth;
  let cropHeight = rotatedHeight;
  let cropX = 0;
  let cropY = 0;
  if (edit.cropAspect !== "original") {
    const ratio = ASPECT_RATIO[edit.cropAspect];
    if (rotatedWidth / rotatedHeight > ratio) {
      cropWidth = rotatedHeight * ratio;
      cropX = (rotatedWidth - cropWidth) / 2;
    } else {
      cropHeight = rotatedWidth / ratio;
      cropY = (rotatedHeight - cropHeight) / 2;
    }
  }
  let outputWidth: number;
  let outputHeight: number;
  if (edit.upscaleTarget !== "none") {
    const bound = UPSCALE_BOUNDS[edit.upscaleTarget];
    const widthLimit = maxWidth === null ? bound.width : Math.min(bound.width, maxWidth);
    const heightLimit = maxHeight === null ? bound.height : Math.min(bound.height, maxHeight);
    const scale = Math.min(widthLimit / cropWidth, heightLimit / cropHeight);
    outputWidth = Math.max(1, Math.round(cropWidth * scale));
    outputHeight = Math.max(1, Math.round(cropHeight * scale));
  } else {
    const output = targetSize(cropWidth, cropHeight, maxWidth, maxHeight);
    outputWidth = Math.max(1, Math.round(output.width));
    outputHeight = Math.max(1, Math.round(output.height));
  }
  const changed = edit.rotation !== 0 || edit.flipHorizontal || edit.flipVertical || edit.cropAspect !== "original" || outputWidth !== cropWidth || outputHeight !== cropHeight ||
    edit.brightness !== 100 || edit.contrast !== 100 || edit.saturation !== 100 || edit.exposure !== 0 || edit.sharpness !== 0;
  return { rotatedWidth, rotatedHeight, cropX, cropY, cropWidth, cropHeight, outputWidth, outputHeight, changed };
}

type Matrix = [number, number, number, number, number, number];

function multiply(left: Matrix, right: Matrix): Matrix {
  const [a, b, c, d, e, f] = left;
  const [g, h, i, j, k, l] = right;
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];
}

/** Source-pixel to output-pixel affine matrix, composed as EXIF → rotate → flip → crop/resize. */
export function imageEditMatrix(
  sourceWidth: number,
  sourceHeight: number,
  exifOrientation: number,
  edit: ImageEditSettings,
  geometry: EditGeometry,
): Matrix {
  const orientationMatrices: Record<number, Matrix> = {
    2: [-1, 0, 0, 1, sourceWidth, 0],
    3: [-1, 0, 0, -1, sourceWidth, sourceHeight],
    4: [1, 0, 0, -1, 0, sourceHeight],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, sourceHeight, 0],
    7: [0, -1, -1, 0, sourceHeight, sourceWidth],
    8: [0, -1, 1, 0, 0, sourceWidth],
  };
  const orient = orientationMatrices[exifOrientation] ?? [1, 0, 0, 1, 0, 0];
  const shownWidth = exifOrientation >= 5 ? sourceHeight : sourceWidth;
  const shownHeight = exifOrientation >= 5 ? sourceWidth : sourceHeight;
  const rotate: Matrix = edit.rotation === 90
    ? [0, 1, -1, 0, shownHeight, 0]
    : edit.rotation === 180
      ? [-1, 0, 0, -1, shownWidth, shownHeight]
      : edit.rotation === 270
        ? [0, -1, 1, 0, 0, shownWidth]
        : [1, 0, 0, 1, 0, 0];
  const flip: Matrix = [
    edit.flipHorizontal ? -1 : 1,
    0,
    0,
    edit.flipVertical ? -1 : 1,
    edit.flipHorizontal ? geometry.rotatedWidth : 0,
    edit.flipVertical ? geometry.rotatedHeight : 0,
  ];
  const scaleX = geometry.outputWidth / geometry.cropWidth;
  const scaleY = geometry.outputHeight / geometry.cropHeight;
  const crop: Matrix = [scaleX, 0, 0, scaleY, -geometry.cropX * scaleX, -geometry.cropY * scaleY];
  return multiply(crop, multiply(flip, multiply(rotate, orient)));
}
