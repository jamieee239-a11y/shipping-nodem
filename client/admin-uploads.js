import { upload } from '@vercel/blob/client';

const forms = [...document.querySelectorAll('form')].filter((form) => (
  form.querySelector('input[type="file"][name="photo"]')
  && form.querySelector('input[type="file"][name="video"]')
));

for (const form of forms) {
  const fileInputs = [...form.querySelectorAll('input[type="file"][name="photo"], input[type="file"][name="video"]')];
  const feedback = form.querySelector('[data-upload-feedback]');
  const proofUploaded = form.querySelector('[name="proofUploaded"]');
  if (!feedback || !proofUploaded) continue;

  let submittingAfterUpload = false;
  form.addEventListener('submit', async (event) => {
    if (submittingAfterUpload) return;

    const selectedFiles = fileInputs
      .map((input) => ({ input, file: input.files[0] }))
      .filter(({ file }) => file);
    if (!selectedFiles.length) return;

    event.preventDefault();
    const submitter = event.submitter;
    const submitButtons = [...form.querySelectorAll('button[type="submit"], input[type="submit"]')];
    submitButtons.forEach((button) => {
      button.disabled = true;
    });

    try {
      for (const { input, file } of selectedFiles) {
        const field = input.name;
        const isPhoto = field === 'photo';
        const maxSize = isPhoto ? 10 * 1024 * 1024 : 100 * 1024 * 1024;
        const acceptedTypes = isPhoto
          ? { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }
          : { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' };

        if (!acceptedTypes[file.type]) {
          throw new Error(`Choose a supported ${field} format.`);
        }
        if (file.size > maxSize) {
          throw new Error(`${isPhoto ? 'Photos' : 'Videos'} must be ${isPhoto ? '10' : '100'} MB or smaller.`);
        }

        feedback.textContent = `Uploading ${field}...`;
        const blob = await upload(
          `shipment-proof/${field}/${crypto.randomUUID()}${acceptedTypes[file.type]}`,
          file,
          {
            access: 'public',
            handleUploadUrl: '/api/blob-upload',
            clientPayload: JSON.stringify({ field }),
            contentType: file.type,
            multipart: !isPhoto,
            onUploadProgress: ({ percentage }) => {
              feedback.textContent = `Uploading ${field}: ${Math.round(percentage)}%`;
            },
          }
        );

        const urlInput = form.querySelector(`[name="proof[${field}Url]"]`);
        if (!urlInput) throw new Error('The proof URL field is missing.');
        urlInput.value = blob.url;

        const preview = document.getElementById(isPhoto ? 'photoPreview' : 'videoPreview');
        if (preview) {
          preview.src = blob.url;
          preview.classList.remove('hidden');
        }
        input.value = '';
        proofUploaded.value = '1';
      }

      feedback.textContent = 'Upload complete. Saving shipment...';
      submittingAfterUpload = true;
      if (submitter) form.requestSubmit(submitter);
      else form.requestSubmit();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Upload failed. Please try again.';
      feedback.textContent = message.includes('client token')
        ? `${message}. Check the admin session and BLOB_READ_WRITE_TOKEN.`
        : message;
      submitButtons.forEach((button) => {
        button.disabled = false;
      });
    }
  });
}
