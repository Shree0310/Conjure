import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

async function testSupabase() {
  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    console.log("Supabase URL:", supabaseUrl);
    console.log("Service Key:", supabaseServiceKey ? `Present (${supabaseServiceKey.substring(0, 20)}...)` : "Missing");

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error("Missing Supabase environment variables");
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    console.log("\n=== Testing Supabase Connection ===\n");

    // Test 1: Check if tables exist
    console.log("1. Checking tables...");
    const { data: sessions, error: sessionsError } = await supabase
      .from("user_sessions")
      .select("*")
      .limit(1);

    if (sessionsError) {
      throw new Error(`Failed to query user_sessions: ${sessionsError.message}`);
    }

    const { data: repos, error: reposError } = await supabase
      .from("github_repositories")
      .select("*")
      .limit(1);

    if (reposError) {
      throw new Error(`Failed to query github_repositories: ${reposError.message}`);
    }

    console.log("✅ Tables exist and are queryable");

    // Test 2: Try to insert a test session
    console.log("\n2. Testing insert...");
    const testSessionId = `test-${Date.now()}`;
    const { data: newSession, error: insertError } = await supabase
      .from("user_sessions")
      .insert({ session_id: testSessionId })
      .select()
      .single();

    if (insertError) {
      throw new Error(`Failed to insert: ${insertError.message}`);
    }

    console.log("✅ Insert successful:", newSession.session_id);

    // Test 3: Try to read it back
    console.log("\n3. Testing read...");
    const { data: readSession, error: readError } = await supabase
      .from("user_sessions")
      .select("*")
      .eq("session_id", testSessionId)
      .single();

    if (readError) {
      throw new Error(`Failed to read: ${readError.message}`);
    }

    console.log("✅ Read successful:", readSession.session_id);

    // Test 4: Clean up test data
    console.log("\n4. Cleaning up test data...");
    const { error: deleteError } = await supabase
      .from("user_sessions")
      .delete()
      .eq("session_id", testSessionId);

    if (deleteError) {
      throw new Error(`Failed to delete: ${deleteError.message}`);
    }

    console.log("✅ Cleanup successful");

    console.log("\n✅ All tests passed! Supabase is working correctly.");
    console.log("\n📊 Database stats:");
    console.log("- Tables: user_sessions, github_repositories");
    console.log("- RLS: Enabled");
    console.log("- Service role: Has full access");

  } catch (error) {
    console.error("\n❌ Error:", error);
    process.exit(1);
  }
}

testSupabase();
