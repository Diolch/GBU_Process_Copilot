-- 005：参与者名额落到活动行
--
-- 原因：报名与候补每写一次都要判断「还有没有位」。
-- 原先 participant_capacity 只存在发布快照 JSON 里，每次都要解析文本，
-- 既慢也容易和活动行不一致。名额是活动的基本属性，应当与时间、场地同处一行。

ALTER TABLE activities ADD COLUMN participant_capacity INTEGER;

UPDATE activities
   SET participant_capacity = (
     SELECT json_extract(p.public_payload, '$.participant_capacity')
       FROM publications p
      WHERE p.activity_id = activities.id
      ORDER BY p.version DESC LIMIT 1
   )
 WHERE participant_capacity IS NULL;
