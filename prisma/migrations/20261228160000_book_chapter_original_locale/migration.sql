-- The language of "originalTitle" (#3036), a BCP 47 tag such as zh-Hant or en,
-- so a screen reader does not read a Chinese heading as Bulgarian. Null for
-- every chapter written before: a book is seeded from a file the operator
-- holds, and no language is safer than a guessed one.
ALTER TABLE "BookChapter" ADD COLUMN "originalLocale" TEXT;
