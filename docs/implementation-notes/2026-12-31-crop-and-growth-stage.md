# 2026-12-31: the crop and its growth stage come first

Issue #4123, the owner's request. A new spraying or fertilising asks for the crop
and, under it, the crop's growth stage, at the top of the first step. In the chat
the assistant asks for both and gives the answers as buttons.

- **What is stored is the text** «Братене (BBCH 21–29)», in the column there was
  (`OperationParcel.phenophase`). It admits a code or a name, so a stage of the
  person's own, or «Братене (BBCH 25)», is as good.
- **The lists** are in `src/lib/agro/growth-stages.ts`: the BBCH monograph's codes
  under the names in use, for eleven groups of crops, and the scale's own
  principal stages for the rest. They travel with `GET /parcels/by-crop`, which
  the phone and the website read already and keep for a day with no signal.
- **It stays optional.** «Не знам» in the chat opens the form without it.
- **The assistant used to be told never to ask for it** (#3467). It is asked for
  last, when nothing else is missing, so it is one question more and never two.
- **A crop beside a field narrows it.** «Север, пшеница» took every wheat field of
  the farm as well. Once the crop is asked for, that would be every answer.
- **`replies`** is a new part of an answer, only for an app that names it in
  `X-Agrent-Proposals`. An older one gets the answers in the question's words.
