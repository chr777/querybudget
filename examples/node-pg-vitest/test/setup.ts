import pg from 'pg';
import { instrumentPg } from '@querybudget/pg';

// Patches pg.Client / pg.Pool once; every query of every pool is recorded into the current test's scope.
instrumentPg(pg);
