/**
 * The database client of a script run by hand. Prisma 7 needs the driver adapter:
 * a bare `new PrismaClient()` type-checks and throws before it reaches the
 * database, which eight owner scripts did until they were needed (#3924).
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

export function scriptPrisma(): PrismaClient {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required');
    return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
