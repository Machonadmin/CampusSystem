-- ═════════════════════════════════════════════════════════════════════
-- «חיבור לעוזר AI» — то же право claude.connect, теперь и для ChatGPT
-- (решение владельца 2026-12-08). Меняются только названия и описания права
-- и его раздела на экране «אבטחת מידע»; код права (claude.connect), выдачи
-- людям и подключения не меняются.
--
-- Идемпотентно. Применять ВРУЧНУЮ через Supabase Dashboard SQL Editor.
-- ═════════════════════════════════════════════════════════════════════

UPDATE module_privileges SET
  privilege_name = 'Подключение ИИ-помощника (Claude, ChatGPT) к системе',
  name_he = 'חיבור לעוזר AI (Claude, ChatGPT)',
  name_ru = 'Подключение ИИ-помощника (Claude, ChatGPT)',
  name_en = 'Connect an AI assistant (Claude, ChatGPT)',
  description_he = 'העובד יכול לחבר את Claude או את ChatGPT למערכת עם השם והסיסמה שלו, ולעבוד בצ''אט: לראות את מה שהוא רואה במערכת ולהוסיף נוכחות, ציונים והערות. מחיקה ושינוי של רשומה קיימת לא אפשריים. כשההרשאה נלקחת, החיבור מפסיק לעבוד תוך שעה לכל היותר.',
  description_ru = 'Сотрудник может подключить Claude или ChatGPT к системе своим логином и работать в чате: видеть то, что он видит в системе, и добавлять посещаемость, оценки и заметки. Удалять и менять существующие записи нельзя. Если право снять, подключение перестаёт работать не позже чем через час.',
  description_en = 'The employee can connect Claude or ChatGPT to the system with their own login and work in chat: see what they see in the system and add attendance, grades and notes. Deleting or changing existing records is not possible. When the permission is removed, the connection stops working within an hour.'
WHERE module = 'claude' AND privilege_code = 'connect';

UPDATE security_tree_nodes SET
  name_he = 'חיבור לעוזר AI',
  name_ru = 'Подключение ИИ-помощника',
  name_en = 'Connect an AI assistant',
  description_he = 'עבודה עם נתוני המערכת מתוך צ''אט עם Claude או ChatGPT, בשם העובד ועם ההרשאות שלו.',
  description_ru = 'Работа с данными системы из чата с Claude или ChatGPT, от имени сотрудника и с его правами.',
  description_en = 'Working with the system''s data from a chat with Claude or ChatGPT, as the employee and with their permissions.'
WHERE module_code = 'claude' AND parent_id IS NULL;

-- Самопроверка.
DO $$
DECLARE n INT;
BEGIN
  SELECT count(*) INTO n FROM module_privileges
   WHERE module = 'claude' AND privilege_code = 'connect' AND name_he = 'חיבור לעוזר AI (Claude, ChatGPT)';
  IF n <> 1 THEN RAISE EXCEPTION 'Название права claude.connect не обновилось (строк: %).', n; END IF;
END $$;
