import path from 'node:path';
import mongoose from 'mongoose';

async function main(): Promise<number> {
  const [root, ...extraArgs] = process.argv.slice(2);
  // The stored root can differ from the local mount path. Require its exact
  // spelling and let the database verify that it identifies an ingested root.
  if (
    !root ||
    extraArgs.length ||
    !path.posix.isAbsolute(root) ||
    root.endsWith('/') ||
    root.includes('\\') ||
    root !== root.trim() ||
    root !== path.posix.normalize(root)
  ) {
    console.error(
      'Usage: node dist/scripts/requestAstRebuild.js /absolute/stored-repository-root',
    );
    return 1;
  }

  const uri = process.env.CODEINFO_MONGO_URI?.trim();
  if (!uri) {
    console.error('Set CODEINFO_MONGO_URI to the intended MongoDB instance.');
    return 1;
  }

  const { AstRebuildRequestError, requestAstRebuild } = await import(
    '../mongo/astBuild.js'
  );
  try {
    // The server connection helper logs the URI. Keep credentials and
    // unrelated collection initialization out of this administrative command.
    await mongoose.connect(uri, {
      autoCreate: false,
      autoIndex: false,
      serverSelectionTimeoutMS: 5000,
    });
    await requestAstRebuild(root);
  } catch (error) {
    if (!(error instanceof AstRebuildRequestError)) throw error;
    console.error(error.message);
    return 1;
  } finally {
    await mongoose.disconnect();
  }

  console.log(
    `AST rebuild requested for ${JSON.stringify(root)}. Re-ingest that repository to run it.`,
  );
  return 0;
}

try {
  process.exitCode = await main();
} catch {
  console.error('Could not confirm the AST rebuild request in MongoDB.');
  process.exitCode = 1;
}
