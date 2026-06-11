import { Pool } from 'pg';

async function main() {
  const pool = new Pool({ connectionString: 'postgres://postgres:postgres@127.0.0.1:5432/weibogroup' });

  // 1. How many user_profiles have actual rich data?
  console.log('=== user_profiles 字段填充情况 ===\n');
  const total = await pool.query('SELECT count(*)::int FROM user_profiles');
  console.log('总行数: ' + total.rows[0].cnt);

  const r = await pool.query(`
    SELECT
      count(*) as total,
      count(screen_name) filter (where screen_name is not null and screen_name <> '') as has_screen_name,
      count(gender) filter (where gender is not null) as has_gender,
      count(birthday) filter (where birthday is not null and birthday <> '') as has_birthday,
      count(location) filter (where location is not null and location <> '') as has_location,
      count(description) filter (where description is not null and description <> '') as has_description,
      count(profile_url) filter (where profile_url is not null and profile_url <> '') as has_profile_url,
      count(avatar_url) filter (where avatar_url is not null and avatar_url <> '') as has_avatar_url,
      count(avatar_hd_url) filter (where avatar_hd_url is not null and avatar_hd_url <> '') as has_avatar_hd,
      count(statuses_count) filter (where statuses_count is not null) as has_statuses_count,
      count(followers_count) filter (where followers_count is not null) as has_followers_count,
      count(friends_count) filter (where friends_count is not null) as has_friends_count,
      count(education) filter (where education is not null and education <> '') as has_education,
      count(work_experience) filter (where work_experience is not null and work_experience <> '') as has_work_experience,
      count(verified) filter (where verified <> 0) as verified_count,
      count(raw_json) filter (where raw_json is not null) as has_raw_json
    FROM user_profiles
  `);
  console.table(r.rows[0]);

  // 2. Show a fully populated profile
  console.log('\n=== 一个资料最全的用户 ===');
  const full = await pool.query(`
    SELECT uid, screen_name, gender, birthday, location, description,
           statuses_count, followers_count, friends_count,
           profile_url, avatar_url IS NOT NULL as has_avatar,
           avatar_hd_url IS NOT NULL as has_hd_avatar,
           education, work_experience,
           verified, verified_type, verified_reason,
           to_timestamp(scraped_at)::text as scraped_at
    FROM user_profiles
    WHERE raw_json IS NOT NULL
      AND description IS NOT NULL AND description <> ''
      AND gender IS NOT NULL
    LIMIT 1
  `);
  if (full.rows[0]) {
    for (const [k, v] of Object.entries(full.rows[0])) {
      console.log(`  ${k}: ${typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '...' : v}`);
    }
  }

  // 3. Show the message sender with most messages (probably has full profile)
  console.log('\n=== 发言最多的用户 ===');
  const top = await pool.query(`
    SELECT m.sender_uid, m.sender_name,
           count(*) as msg_count,
           up.gender, up.location, up.description, up.followers_count,
           up.verified, up.avatar_url IS NOT NULL as has_avatar
    FROM messages m
    LEFT JOIN user_profiles up ON up.uid = m.sender_uid
    WHERE m.is_deleted = 0 AND m.sender_uid IS NOT NULL
    GROUP BY m.sender_uid, m.sender_name, up.gender, up.location, up.description, up.followers_count, up.verified, up.avatar_url
    ORDER BY count(*) DESC
    LIMIT 5
  `);
  console.table(top.rows);

  // 4. Check: how many profiles have ONLY basic seed data (raw_json IS NULL)
  console.log('\n=== 只有基础种子数据 (raw_json IS NULL) 的用户 ===');
  const seedOnly = await pool.query(`
    SELECT count(*)::int FROM user_profiles WHERE raw_json IS NULL
  `);
  console.log('raw_json IS NULL: ' + seedOnly.rows[0].cnt + ' / ' + total.rows[0].cnt);

  await pool.end();
}

main().catch((err) => { console.error(err); process.exit(1); });
