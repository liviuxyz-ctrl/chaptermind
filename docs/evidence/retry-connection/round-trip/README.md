# One tag, two devices

The registered Brave extension at 49f7a85a and a signed Android test build used the same work account on private staging. The test used an existing video. It did not play the video, add a new one, call an AI provider or start a backup.

| Account status in Brave | The one temporary tag in Brave |
| --- | --- |
| ![Signed in](checked-signed-in.png) | ![Temporary review tag](tag-sent.png) |

1. Brave added one unique tag using the Library editor. The service received exactly one write. Android showed that tag once on the same saved video.
2. Android previewed one removal on one video and applied it. The app showed “1 video updated” and “Saved”.
3. On cold start, Brave renewed the session, read the changed record and displayed the original tags without any write. The state persisted across an offline restart and an automatic reconnect.
4. The Android Library was refreshed and the same record reopened. The temporary tag was gone. This step checked screen navigation. It did not restart the Android process.

The final service record matched all original fields except the expected edit timestamp and revision. The original tags remained in order. Other video revisions, the saved bookmark and the provider revision were unchanged.

Only the status label and test-created tag are shown here. The Android account screen is protected. No account identifiers, saved content, session data or private service addresses are included. GitHub backup, model changes and sign-out require independent verification.
