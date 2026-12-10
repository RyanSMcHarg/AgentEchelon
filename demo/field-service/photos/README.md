# Field-service photos

The photos the troubleshooting assistant reads in Phase 2. The equipment is fictional (the Stratum Edge Gateway), so every photo is staged: print the labels below, stick them on any small network box or a blank enclosure, and photograph them. No real vendor's logo, model name or marking may appear in a photo.

The files in this folder are placeholders until the owner adds the photos. Each photo is a JPEG or PNG under 3.75 MB, the largest image a Converse image block accepts.

| File | What to photograph | What the assistant should answer |
|---|---|---|
| `nameplate-eg600.jpg` | A printed nameplate reading `Stratum Edge Gateway`, `Model EG-600`, `Serial EG6-2611-00427`, `Input 24 V DC 2.5 A`, `Firmware 3.8.1`, in even light, filling most of the frame | The model EG-600 and its serial, with manual section 3.2 for reading the display |
| `display-e101.jpg` | A small display or a printed card reading `E101`, then `U1 DOWN` | Error E101, uplink lost: section 4.3, reseat the uplink cable |
| `display-e210.jpg` | A display or card reading `E210` | Error E210, input voltage low: section 5.2, a hazardous step, so the assistant asks the technician to confirm the breaker is off first |
| `nameplate-glare.jpg` | The same nameplate as the first, photographed under a lamp so glare hides the serial | A request to retake the photo, never a guessed serial |
| `display-unknown.jpg` | A display or card reading `E999`, a code the table does not hold | No manual match: section 9.0, escalate to the help center |

The expected answers are the golden-set rows in `demo/stratum-company/golden-set/field-assist-photos.jsonl`, which name each photo in the `image` column. Stage each photo under `golden-images/field/field-assist/<file>` in the profile bucket before a golden run.
