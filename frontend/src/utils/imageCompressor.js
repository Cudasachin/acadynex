/**
 * Client-Side Canvas Image Compressor
 * Resizes large smartphone camera photos (5-10MB) to high-quality compressed JPEGs (~300-450KB)
 * before upload, saving bandwidth and server storage while maintaining crystal clear readability
 * for teacher evaluation of handwritten homework pages.
 */

export async function compressImage(file, options = {}) {
  const {
    maxWidth = 1920,
    maxHeight = 1920,
    quality = 0.80,
    outputType = 'image/jpeg'
  } = options;

  // If not an image (e.g., PDF or document), return original file
  if (!file.type || !file.type.startsWith('image/')) {
    return {
      file,
      name: file.name,
      originalSize: file.size,
      compressedSize: file.size,
      isCompressed: false,
      previewUrl: URL.createObjectURL(file),
      type: file.type
    };
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;

        // Calculate aspect-ratio preserved dimensions
        if (width > maxWidth || height > maxHeight) {
          if (width / height > maxWidth / maxHeight) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          } else {
            width = Math.round((width * maxHeight) / height);
            maxHeight ? (height = maxHeight) : (height = Math.round((height * maxWidth) / width));
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d');
        // Smooth scaling
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, height);

        canvas.toBlob(
          (blob) => {
            if (!blob) {
              // Fallback to original file if compression fails
              resolve({
                file,
                name: file.name,
                originalSize: file.size,
                compressedSize: file.size,
                isCompressed: false,
                previewUrl: e.target.result,
                type: file.type
              });
              return;
            }

            const cleanFileName = file.name.replace(/\.[^/.]+$/, '') + '.jpg';
            const compressedFile = new File([blob], cleanFileName, {
              type: outputType,
              lastModified: Date.now()
            });

            resolve({
              file: compressedFile,
              name: cleanFileName,
              originalSize: file.size,
              compressedSize: compressedFile.size,
              isCompressed: compressedFile.size < file.size,
              previewUrl: URL.createObjectURL(blob),
              type: outputType,
              width,
              height
            });
          },
          outputType,
          quality
        );
      };

      img.onerror = () => {
        resolve({
          file,
          name: file.name,
          originalSize: file.size,
          compressedSize: file.size,
          isCompressed: false,
          previewUrl: e.target.result,
          type: file.type
        });
      };

      img.src = e.target.result;
    };

    reader.onerror = () => {
      resolve({
        file,
        name: file.name,
        originalSize: file.size,
        compressedSize: file.size,
        isCompressed: false,
        previewUrl: '',
        type: file.type
      });
    };

    reader.readAsDataURL(file);
  });
}

/**
 * Format bytes to readable string (e.g. "1.4 MB", "340 KB")
 */
export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}
